using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace ClaudeForVisualStudio.Infrastructure
{
    /// <summary>Helpers for best-effort code paths that must never bring Visual Studio down.</summary>
    internal static class ExceptionExtensions
    {
        /// <summary>
        /// True for exceptions that signal a corrupted process and must not be swallowed.
        /// Everything else can be caught in best-effort code (timers, event handlers, background threads, cleanup).
        /// </summary>
        public static bool IsCriticalFailure(this Exception exception) =>
            exception is OutOfMemoryException
            || exception is StackOverflowException
            || exception is AccessViolationException
            || exception is ThreadAbortException
            || exception is SEHException;
    }
}
