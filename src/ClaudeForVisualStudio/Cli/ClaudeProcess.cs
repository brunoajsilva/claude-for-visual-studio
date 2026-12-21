using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using ClaudeForVisualStudio.Infrastructure;

namespace ClaudeForVisualStudio.Cli
{
    /// <summary>
    /// One "claude -p --input-format stream-json --output-format stream-json" process.
    /// stdout is read line by line (one JSON message per line); stdin is written in order on a dedicated thread,
    /// as UTF-8 without BOM, so writes never block the Visual Studio UI thread.
    /// </summary>
    internal sealed class ClaudeProcess : IDisposable
    {
        private readonly Process _process;
        private readonly StreamWriter _stdin;
        private readonly BlockingCollection<string> _pendingWrites = new BlockingCollection<string>();
        private int _exited;

        private ClaudeProcess(string id, Process process)
        {
            Id = id;
            _process = process;
            _stdin = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
        }

        /// <summary>Raised on a background thread for every non-empty stdout line.</summary>
        public event Action<string> LineReceived;

        /// <summary>Raised on a background thread with chunks of stderr.</summary>
        public event Action<string> ErrorReceived;

        /// <summary>Raised once, on a background thread, with the exit code.</summary>
        public event Action<int> Exited;

        public string Id { get; }

        public int ProcessId => _process.Id;

        public static ClaudeProcess Start(string id, CliInfo cli, string workingDirectory, IList<string> arguments, string extraArguments, bool discoverGatewayModels)
        {
            var allArguments = new List<string>(arguments);
            if (!string.IsNullOrWhiteSpace(extraArguments))
            {
                allArguments.AddRange(SplitArguments(extraArguments));
            }

            var startInfo = ProcessRunner.CreateStartInfo(cli.Path, string.Join(" ", allArguments.Select(ProcessRunner.Quote)), workingDirectory, redirectInput: true);
            startInfo.EnvironmentVariables["FORCE_COLOR"] = "0";
            startInfo.EnvironmentVariables.Remove("CLAUDECODE"); // do not inherit markers from a parent Claude Code session
            GatewaySettings.ApplyTo(startInfo.EnvironmentVariables, discoverGatewayModels);

            var process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
            if (!process.Start())
            {
                throw new InvalidOperationException("The Claude Code process did not start.");
            }

            JobObject.Shared.Add(process);

            var claude = new ClaudeProcess(id, process);
            claude.StartPumps();
            return claude;
        }

        /// <summary>Queues data (usually one JSON line ending in \n) to be written to stdin.</summary>
        public void Write(string data)
        {
            if (_exited == 1 || _pendingWrites.IsAddingCompleted)
            {
                return;
            }

            try
            {
                _pendingWrites.Add(data);
            }
            catch (InvalidOperationException)
            {
                // Completed or disposed concurrently by Dispose (ObjectDisposedException is an InvalidOperationException).
            }
        }

        /// <summary>Kills the process and everything it started (shells, builds).</summary>
        public void Kill()
        {
            try
            {
                if (_process.HasExited)
                {
                    return;
                }

                var taskKill = new ProcessStartInfo(ProcessRunner.SystemTool("taskkill.exe"), $"/PID {_process.Id} /T /F") { CreateNoWindow = true, UseShellExecute = false };
                using (var killer = Process.Start(taskKill))
                {
                    killer?.WaitForExit(3000);
                }

                if (!_process.HasExited)
                {
                    _process.Kill();
                }
            }
            catch (InvalidOperationException)
            {
                // Already exited.
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // Access denied while exiting, or taskkill is not available.
            }
            catch (NotSupportedException)
            {
                // The process object is no longer valid.
            }
        }

        public void Dispose()
        {
            _pendingWrites.CompleteAdding();
            Kill();
            try
            {
                _stdin.Dispose();
            }
            catch (IOException)
            {
                // The pipe is already closed.
            }

            _process.Dispose();

            // _pendingWrites is not disposed: the stdin thread may still be leaving GetConsumingEnumerable.
        }

        private static IEnumerable<string> SplitArguments(string commandLine)
        {
            var current = new StringBuilder();
            var inQuotes = false;
            foreach (var ch in commandLine)
            {
                if (ch == '"')
                {
                    inQuotes = !inQuotes;
                    continue;
                }

                if (char.IsWhiteSpace(ch) && !inQuotes)
                {
                    if (current.Length > 0)
                    {
                        yield return current.ToString();
                        current.Clear();
                    }

                    continue;
                }

                current.Append(ch);
            }

            if (current.Length > 0)
            {
                yield return current.ToString();
            }
        }

        private void StartPumps()
        {
            StartThread("stdout", () =>
            {
                string line;
                while ((line = _process.StandardOutput.ReadLine()) != null)
                {
                    if (line.Length > 0)
                    {
                        LineReceived?.Invoke(line);
                    }
                }

                OnExited();
            });

            StartThread("stderr", () =>
            {
                var buffer = new char[4096];
                int read;
                while ((read = _process.StandardError.Read(buffer, 0, buffer.Length)) > 0)
                {
                    ErrorReceived?.Invoke(new string(buffer, 0, read));
                }
            });

            StartThread("stdin", () =>
            {
                foreach (var data in _pendingWrites.GetConsumingEnumerable())
                {
                    if (_exited == 1)
                    {
                        break;
                    }

                    _stdin.Write(data);
                }
            });
        }

        private void StartThread(string name, Action body)
        {
            var thread = new Thread(() =>
            {
                // An exception escaping a background thread would take Visual Studio down with it,
                // so these pumps catch everything: closed pipes, disposal, and failures in event handlers.
                try
                {
                    body();
                }
                catch (Exception ex)
                {
                    if (!(ex is IOException || ex is ObjectDisposedException || ex is InvalidOperationException))
                    {
                        Log($"{name} pump stopped: {ex}");
                    }
                }

                if (name == "stdout")
                {
                    try
                    {
                        OnExited();
                    }
                    catch (Exception ex)
                    {
                        Log("exit notification failed: " + ex);
                    }
                }
            })
            {
                IsBackground = true,
                Name = $"claude-{name}-{Id}",
            };
            thread.Start();
        }

        private void OnExited()
        {
            if (Interlocked.Exchange(ref _exited, 1) == 1)
            {
                return;
            }

            var exitCode = -1;
            try
            {
                _process.WaitForExit(3000);
                exitCode = _process.ExitCode;
            }
            catch (InvalidOperationException)
            {
                // No exit code available.
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // No exit code available.
            }

            Exited?.Invoke(exitCode);
        }

        private static void Log(string message)
        {
            try
            {
                Microsoft.VisualStudio.Shell.ActivityLog.LogWarning("ClaudeForVisualStudio", "Claude process: " + message);
            }
            catch (Exception)
            {
                // The activity log is unavailable while Visual Studio shuts down.
            }
        }
    }
}
