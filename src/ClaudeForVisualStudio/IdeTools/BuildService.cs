using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.VisualStudio.Threading;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>Builds inside Visual Studio and runs tests with "dotnet test" (results read from the .trx files).</summary>
    internal static class BuildService
    {
        private const int MaxErrorsInText = 60;
        private const int MaxFailuresInText = 25;
        private static readonly TimeSpan BuildTimeout = TimeSpan.FromMinutes(30);
        private static readonly TimeSpan TestTimeout = TimeSpan.FromMinutes(30);
        private static readonly SemaphoreSlim BuildLock = new SemaphoreSlim(1, 1);

        private static BuildEvents _buildEvents; // must be kept alive, or DTE stops raising the events
        private static TaskCompletionSource<bool> _buildDone;

        private static DTE2 Dte
        {
            get
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                return Package.GetGlobalService(typeof(SDTE)) as DTE2;
            }
        }

        /// <summary>Builds the solution, or one project, with the active configuration and returns the errors.</summary>
        public static async Task<IdeToolResult> BuildAsync(string projectName, CancellationToken cancellationToken)
        {
            await BuildLock.WaitAsync(cancellationToken);
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                var dte = Dte;
                var solutionBuild = dte.Solution?.SolutionBuild;
                if (solutionBuild == null || string.IsNullOrEmpty(dte.Solution.FullName))
                {
                    return IdeToolResult.Failure("There is no solution open to build.");
                }

                SyncOpenDocuments();
                EnsureBuildEvents(dte);

                // If a build is already running (for example one the user started), wait for it first.
                if (solutionBuild.BuildState == vsBuildState.vsBuildStateInProgress)
                {
                    _buildDone = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                    await WaitAsync(_buildDone.Task, BuildTimeout, cancellationToken);
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                }

                var stopwatch = Stopwatch.StartNew();
                _buildDone = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var target = "solution";
                if (!string.IsNullOrWhiteSpace(projectName))
                {
                    var project = FindProject(dte, projectName) ?? throw new ArgumentException($"There is no project named \"{projectName}\" in the solution.");
                    target = project.Name;
                    solutionBuild.BuildProject(solutionBuild.ActiveConfiguration.Name, project.UniqueName, false);
                }
                else
                {
                    solutionBuild.Build(false);
                }

                await WaitAsync(_buildDone.Task, BuildTimeout, cancellationToken);
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                var failedProjects = solutionBuild.LastBuildInfo;

                await Task.Delay(700, cancellationToken); // the Error List updates right after the build finishes
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

                var errorList = EditorService.Instance.GetErrorList();
                var errors = new JArray(errorList.Where(e => (string)e["severity"] == "error"));
                var warningCount = errorList.Count(e => (string)e["severity"] == "warning");
                var succeeded = failedProjects == 0 && errors.Count == 0;

                var text = new StringBuilder(succeeded
                    ? $"Build of the {target} succeeded"
                    : $"Build of the {target} failed: {errors.Count} error(s), {failedProjects} project(s) failed");
                text.Append($" ({warningCount} warning(s), {stopwatch.Elapsed.TotalSeconds:0}s).\n");
                foreach (var error in errors.Take(MaxErrorsInText))
                {
                    text.Append($"- {error["file"]}({error["line"]}): {error["description"]}\n");
                }

                var data = new JObject
                {
                    ["ok"] = succeeded,
                    ["errors"] = errors,
                    ["warnings"] = warningCount,
                    ["failedProjects"] = failedProjects,
                    ["durationMs"] = (long)stopwatch.Elapsed.TotalMilliseconds,
                };
                return succeeded ? IdeToolResult.Success(text.ToString(), data) : IdeToolResult.Failure(text.ToString(), data);
            }
            finally
            {
                BuildLock.Release();
            }
        }

        /// <summary>Runs "dotnet test" on the solution (or a project) and summarizes the failures.</summary>
        public static async Task<IdeToolResult> RunTestsAsync(string target, string filter, string workingDirectory, CancellationToken cancellationToken)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var root = WorkspaceService.Instance.GetRoot();
            var solutionFile = Dte.Solution?.FullName;
            SyncOpenDocuments();

            if (string.IsNullOrWhiteSpace(target))
            {
                target = !string.IsNullOrEmpty(solutionFile) && File.Exists(solutionFile) ? solutionFile : workingDirectory ?? root;
            }
            else
            {
                target = PathUtilities.Resolve(target, workingDirectory ?? root);
            }

            await TaskScheduler.Default;
            var resultsDirectory = Path.Combine(Path.GetTempPath(), "ClaudeForVisualStudio", "tests", Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(resultsDirectory);
            try
            {
                var arguments = new StringBuilder($"test {ProcessRunner.Quote(target)} --nologo --logger \"trx;LogFilePrefix=claude\" --results-directory {ProcessRunner.Quote(resultsDirectory)}");
                if (!string.IsNullOrWhiteSpace(filter))
                {
                    arguments.Append(" --filter ").Append(ProcessRunner.Quote(filter));
                }

                var stopwatch = Stopwatch.StartNew();
                var (exitCode, output) = await RunDotnetAsync(arguments.ToString(), Directory.Exists(workingDirectory) ? workingDirectory : root, cancellationToken);
                var summary = ReadTrxResults(resultsDirectory);
                return Summarize(summary, exitCode, output, stopwatch.Elapsed);
            }
            finally
            {
                TryDeleteDirectory(resultsDirectory);
            }
        }

        private static IdeToolResult Summarize(TestSummary summary, int exitCode, string output, TimeSpan elapsed)
        {
            var succeeded = exitCode == 0 && summary.Failed == 0;
            var data = new JObject
            {
                ["ok"] = succeeded,
                ["total"] = summary.Total,
                ["passed"] = summary.Passed,
                ["failed"] = summary.Failed,
                ["skipped"] = summary.Skipped,
                ["failures"] = summary.Failures,
                ["durationMs"] = (long)elapsed.TotalMilliseconds,
            };

            if (summary.Total == 0 && exitCode != 0)
            {
                data["output"] = output;
                return IdeToolResult.Failure("The tests did not run (probably a build error, or no test project was found). dotnet test output:\n" + output, data);
            }

            var text = new StringBuilder(succeeded ? "All tests passed" : "Some tests failed")
                .Append($": {summary.Passed} passed, {summary.Failed} failed, {summary.Skipped} skipped ({elapsed.TotalSeconds:0}s).\n");
            foreach (var failure in summary.Failures.Take(MaxFailuresInText))
            {
                text.Append($"\n## {failure["name"]}\n{failure["message"]}\n{failure["stack"]}\n");
            }

            if (summary.Failures.Count > MaxFailuresInText)
            {
                text.Append($"\n... and {summary.Failures.Count - MaxFailuresInText} more failing tests.\n");
            }

            return succeeded ? IdeToolResult.Success(text.ToString(), data) : IdeToolResult.Failure(text.ToString(), data);
        }

        private static async Task<(int ExitCode, string Output)> RunDotnetAsync(string arguments, string workingDirectory, CancellationToken cancellationToken)
        {
            var output = new StringBuilder();
            var startInfo = ProcessRunner.CreateStartInfo("dotnet", arguments, workingDirectory, redirectInput: false);
            startInfo.EnvironmentVariables["DOTNET_CLI_UI_LANGUAGE"] = "en";

            using (var process = new System.Diagnostics.Process { StartInfo = startInfo })
            {
                process.OutputDataReceived += (s, e) => Append(output, e.Data);
                process.ErrorDataReceived += (s, e) => Append(output, e.Data);
                process.Start();
                JobObject.Shared.Add(process);
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();

                bool exited;
                using (cancellationToken.Register(() => TryKill(process)))
                {
                    exited = await Task.Run(() => process.WaitForExit((int)TestTimeout.TotalMilliseconds));
                }

                if (!exited)
                {
                    TryKill(process);
                }

                cancellationToken.ThrowIfCancellationRequested();
                var exitCode = process.HasExited ? process.ExitCode : -1;
                string text;
                lock (output)
                {
                    text = output.ToString();
                }

                return (exitCode, Tail(text, 4000));
            }
        }

        private static TestSummary ReadTrxResults(string directory)
        {
            var summary = new TestSummary();
            foreach (var file in Directory.EnumerateFiles(directory, "*.trx", SearchOption.AllDirectories))
            {
                XDocument document;
                try
                {
                    document = XDocument.Load(file);
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    continue; // incomplete or locked .trx file
                }

                var ns = document.Root.Name.Namespace;
                var counters = document.Descendants(ns + "Counters").FirstOrDefault();
                if (counters != null)
                {
                    summary.Total += (int?)counters.Attribute("total") ?? 0;
                    summary.Passed += (int?)counters.Attribute("passed") ?? 0;
                    summary.Failed += (int?)counters.Attribute("failed") ?? 0;
                    summary.Skipped += (int?)counters.Attribute("notExecuted") ?? 0;
                }

                foreach (var result in document.Descendants(ns + "UnitTestResult").Where(r => (string)r.Attribute("outcome") == "Failed"))
                {
                    var errorInfo = result.Descendants(ns + "ErrorInfo").FirstOrDefault();
                    summary.Failures.Add(new JObject
                    {
                        ["name"] = (string)result.Attribute("testName"),
                        ["message"] = Truncate((string)errorInfo?.Element(ns + "Message"), 1500),
                        ["stack"] = Truncate((string)errorInfo?.Element(ns + "StackTrace"), 2500),
                    });
                }
            }

            return summary;
        }

        private static void EnsureBuildEvents(DTE2 dte)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_buildEvents != null)
            {
                return;
            }

            _buildEvents = dte.Events.BuildEvents;
            _buildEvents.OnBuildDone += (scope, action) => _buildDone?.TrySetResult(true);
        }

        /// <summary>
        /// Makes Visual Studio process on-disk changes to open documents (Claude's edits) now, so the build
        /// does not save an older in-memory version over them.
        /// </summary>
        private static void SyncOpenDocuments()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (!(Package.GetGlobalService(typeof(SVsFileChangeEx)) is IVsFileChangeEx fileChange))
            {
                return;
            }

            foreach (Document document in Dte.Documents)
            {
                try
                {
                    if (!string.IsNullOrEmpty(document.FullName))
                    {
                        fileChange.SyncFile(document.FullName);
                    }
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // Some document windows (designers, closing documents) throw from FullName; skip them.
                }
            }
        }

        private static Project FindProject(DTE2 dte, string name)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var normalized = name.Replace('/', '\\');
            foreach (var project in AllProjects(dte.Solution.Projects))
            {
                if (string.Equals(project.Name, name, StringComparison.OrdinalIgnoreCase))
                {
                    return project;
                }

                string fullName;
                try
                {
                    fullName = project.FullName ?? string.Empty;
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    continue; // unloaded projects throw from FullName
                }

                if (string.Equals(Path.GetFileNameWithoutExtension(fullName), name, StringComparison.OrdinalIgnoreCase) ||
                    (fullName.Length > 0 && fullName.EndsWith(normalized, StringComparison.OrdinalIgnoreCase)))
                {
                    return project;
                }
            }

            return null;
        }

        private static IEnumerable<Project> AllProjects(Projects projects)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            foreach (Project project in projects)
            {
                foreach (var expanded in Expand(project))
                {
                    yield return expanded;
                }
            }
        }

        private static IEnumerable<Project> Expand(Project project)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (project == null)
            {
                yield break;
            }

            if (project.Kind != ProjectKinds.vsProjectKindSolutionFolder)
            {
                yield return project;
                yield break;
            }

            foreach (ProjectItem item in project.ProjectItems)
            {
                foreach (var child in Expand(item.SubProject))
                {
                    yield return child;
                }
            }
        }

        private static async Task WaitAsync(Task task, TimeSpan timeout, CancellationToken cancellationToken)
        {
            // The task comes from a TaskCompletionSource (RunContinuationsAsynchronously) completed by the
            // OnBuildDone event; it never needs the UI thread to complete, so awaiting it cannot deadlock.
#pragma warning disable VSTHRD003 // Avoid awaiting foreign Tasks
            var finished = await Task.WhenAny(task, Task.Delay(timeout, cancellationToken));
#pragma warning restore VSTHRD003
            cancellationToken.ThrowIfCancellationRequested();
            if (finished != task)
            {
                throw new TimeoutException("The build took too long.");
            }
        }

        private static void Append(StringBuilder builder, string line)
        {
            if (line == null)
            {
                return;
            }

            lock (builder)
            {
                builder.AppendLine(line);
            }
        }

        private static void TryKill(System.Diagnostics.Process process)
        {
            // Also runs as a cancellation callback, where an exception would surface in whoever cancelled.
            try
            {
                process.Kill();
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Already exited, or access denied while exiting.
            }
        }

        private static void TryDeleteDirectory(string directory)
        {
            try
            {
                Directory.Delete(directory, true);
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // A test host may still hold a file; %TEMP% is cleaned eventually.
            }
        }

        private static string Truncate(string text, int max) =>
            string.IsNullOrEmpty(text) ? text : text.Length <= max ? text.Trim() : text.Substring(0, max).Trim() + "…";

        private static string Tail(string text, int max) => text.Length <= max ? text : "…" + text.Substring(text.Length - max);

        private sealed class TestSummary
        {
            public int Total { get; set; }

            public int Passed { get; set; }

            public int Failed { get; set; }

            public int Skipped { get; set; }

            public JArray Failures { get; } = new JArray();
        }
    }
}
