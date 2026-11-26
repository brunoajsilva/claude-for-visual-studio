using System;
using System.Threading.Tasks;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;

namespace ClaudeForVisualStudio.Infrastructure
{
    /// <summary>Starts asynchronous work that nobody awaits (event handlers, posts from background threads).</summary>
    internal static class BackgroundWork
    {
        /// <summary>
        /// Runs <paramref name="work"/> on the package's JoinableTaskFactory, so Visual Studio waits for it when
        /// the package is disposed, and reports failures to the activity log instead of losing them.
        /// </summary>
        public static void Start(Func<Task> work, string name)
        {
            JoinableTaskFactory factory = ClaudeForVisualStudioPackage.Instance?.JoinableTaskFactory ?? ThreadHelper.JoinableTaskFactory;
            factory.RunAsync(work).FileAndForget("ClaudeForVisualStudio/" + name);
        }
    }
}
