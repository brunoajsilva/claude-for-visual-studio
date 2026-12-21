using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

namespace ClaudeForVisualStudio.Infrastructure
{
    /// <summary>Result of a finished process.</summary>
    internal sealed class ProcessResult
    {
        public ProcessResult(int exitCode, string output, string error)
        {
            ExitCode = exitCode;
            Output = output ?? string.Empty;
            Error = error ?? string.Empty;
        }

        public int ExitCode { get; }

        public string Output { get; }

        public string Error { get; }

        public bool Succeeded => ExitCode == 0;

        /// <summary>The first lines of stderr (or stdout when stderr is empty), for error messages.</summary>
        public string Summary(int maxLines = 8)
        {
            var text = string.IsNullOrWhiteSpace(Error) ? Output : Error;
            return string.Join("\n", text.Trim().Split('\n').Take(maxLines));
        }
    }

    /// <summary>Runs short-lived command line tools (git, az, gh, claude -p) and captures their output.</summary>
    internal static class ProcessRunner
    {
        public static Task<ProcessResult> RunAsync(string fileName, string arguments, string workingDirectory, string standardInput = null, int timeoutMs = 120_000)
        {
            return Task.Run(() =>
            {
                var startInfo = CreateStartInfo(fileName, arguments, workingDirectory, standardInput != null);
                using (var process = Process.Start(startInfo))
                {
                    JobObject.Shared.Add(process);

                    // Start reading before writing stdin: a tool that answers early could otherwise fill its output pipe and stall.
                    var outputTask = process.StandardOutput.ReadToEndAsync();
                    var errorTask = process.StandardError.ReadToEndAsync();

                    if (standardInput != null)
                    {
                        try
                        {
                            using (var writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false)))
                            {
                                writer.Write(standardInput);
                            }
                        }
                        catch (IOException)
                        {
                            // The tool exited without reading all of its input; its exit code and stderr say why.
                        }
                    }

                    if (!process.WaitForExit(timeoutMs))
                    {
                        TryKill(process);
                        return new ProcessResult(-1, string.Empty, $"{Path.GetFileName(fileName)} timed out after {timeoutMs / 1000}s.");
                    }

                    return new ProcessResult(process.ExitCode, outputTask.Result, errorTask.Result);
                }
            });
        }

        /// <summary>
        /// Builds a start info that works for .exe files and for .cmd/.bat shims (npm and Azure CLI install those),
        /// with the user's current PATH and settings even if Visual Studio was started before they changed.
        /// A bare name ("git") is looked up on the PATH here: Windows would try the current folder first, which can be
        /// the solution's, and run a git.exe planted in a repository.
        /// </summary>
        public static ProcessStartInfo CreateStartInfo(string fileName, string arguments, string workingDirectory, bool redirectInput)
        {
            fileName = ResolveExecutable(fileName);
            var isBatch = fileName.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) || fileName.EndsWith(".bat", StringComparison.OrdinalIgnoreCase);
            var startInfo = new ProcessStartInfo
            {
                FileName = isBatch ? SystemTool("cmd.exe") : fileName,
                Arguments = isBatch ? $"/d /s /c \"\"{fileName}\" {arguments}\"" : arguments,
                WorkingDirectory = Directory.Exists(workingDirectory) ? workingDirectory : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = redirectInput,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
            };

            startInfo.EnvironmentVariables["PATH"] = CurrentPath(startInfo.EnvironmentVariables["PATH"]);
            startInfo.EnvironmentVariables["GIT_TERMINAL_PROMPT"] = "0"; // never block waiting for a password

            if (isBatch)
            {
                // The shims call other programs by name (node, python); cmd.exe would look in the working folder first.
                startInfo.EnvironmentVariables["NoDefaultCurrentDirectoryInExePath"] = "1";
            }

            // Pick up a CA bundle configured after Visual Studio started (corporate TLS inspection).
            var caBundle = Environment.GetEnvironmentVariable("REQUESTS_CA_BUNDLE", EnvironmentVariableTarget.User);
            if (!string.IsNullOrEmpty(caBundle))
            {
                startInfo.EnvironmentVariables["REQUESTS_CA_BUNDLE"] = caBundle;
            }

            return startInfo;
        }

        /// <summary>The process PATH merged with the user and machine PATH as they are now in the registry.</summary>
        public static string CurrentPath(string processPath)
        {
            var parts = new[]
            {
                processPath,
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User),
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine),
            };
            return string.Join(";", parts.Where(p => !string.IsNullOrEmpty(p)));
        }

        /// <summary>Full path of a program in System32.</summary>
        public static string SystemTool(string fileName) => Path.Combine(Environment.SystemDirectory, fileName);

        /// <summary>True for "C:\..." and "\\server\...". PATH entries such as "." or "bin" depend on the current folder and are not trusted.</summary>
        public static bool IsFullyQualified(string path) =>
            path != null
            && ((path.Length >= 3 && path[1] == ':' && (path[2] == '\\' || path[2] == '/'))
                || path.StartsWith("\\\\", StringComparison.Ordinal));

        /// <summary>Finds an executable on the current PATH, skipping entries that are not full paths.</summary>
        public static string FindOnPath(string executable)
        {
            foreach (var directory in CurrentPath(Environment.GetEnvironmentVariable("PATH")).Split(';'))
            {
                try
                {
                    var expanded = Environment.ExpandEnvironmentVariables(directory.Trim().Trim('"'));
                    if (!IsFullyQualified(expanded))
                    {
                        continue;
                    }

                    var candidate = Path.Combine(expanded, executable);
                    if (File.Exists(candidate))
                    {
                        return candidate;
                    }
                }
                catch (ArgumentException)
                {
                    // Malformed PATH entry.
                }
            }

            return null;
        }

        /// <summary>Quotes a command line argument following the Windows (CommandLineToArgvW) rules.</summary>
        public static string Quote(string argument)
        {
            if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '"', '&', '|', '<', '>', '^' }) < 0)
            {
                return argument;
            }

            var builder = new StringBuilder("\"");
            var backslashes = 0;
            foreach (var ch in argument)
            {
                if (ch == '\\')
                {
                    backslashes++;
                    continue;
                }

                if (ch == '"')
                {
                    builder.Append('\\', (backslashes * 2) + 1).Append('"');
                }
                else
                {
                    builder.Append('\\', backslashes).Append(ch);
                }

                backslashes = 0;
            }

            builder.Append('\\', backslashes * 2).Append('"');
            return builder.ToString();
        }

        private static string ResolveExecutable(string fileName)
        {
            if (fileName.IndexOfAny(new[] { '\\', '/', ':' }) >= 0)
            {
                return fileName;
            }

            var executable = Path.HasExtension(fileName) ? fileName : fileName + ".exe";
            return FindOnPath(executable) ?? throw new Win32Exception(2, $"{executable} was not found on the PATH.");
        }

        private static void TryKill(Process process)
        {
            try
            {
                process.Kill();
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Already exited, or access denied while exiting.
            }
        }
    }
}
