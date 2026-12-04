using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Commands;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using Microsoft.VisualStudio.Imaging.Interop;
using Microsoft.VisualStudio.Language.Intellisense;
using Microsoft.VisualStudio.Shell;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.QuickActions
{
    /// <summary>
    /// One Claude entry in the light bulb. Invoking it opens the Claude window and sends the "quickAction" command;
    /// the page turns the payload into a prompt (localised, like every message sent on the user's behalf).
    /// </summary>
    internal sealed class ClaudeSuggestedAction : ISuggestedAction
    {
        private readonly JObject _payload;

        public ClaudeSuggestedAction(string displayText, JObject payload)
        {
            DisplayText = displayText;
            _payload = payload;
        }

        public string DisplayText { get; }

        public bool HasActionSets => false;

        public bool HasPreview => false;

        public string IconAutomationText => null;

        public ImageMoniker IconMoniker => default;

        public string InputGestureText => null;

        public Task<IEnumerable<SuggestedActionSet>> GetActionSetsAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IEnumerable<SuggestedActionSet>>(null);

        public Task<object> GetPreviewAsync(CancellationToken cancellationToken) => Task.FromResult<object>(null);

        public void Invoke(CancellationToken cancellationToken)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if ((string)_payload["action"] == "ask")
            {
                // Same as "Ask Claude" in the context menu: the selection becomes the composer's context.
                ClaudeCommands.RunInClaude(control =>
                {
                    ThreadHelper.ThrowIfNotOnUIThread();
                    EditorService.Instance.PushContextNow();
                    control.SendCommand("askAboutSelection");
                });
                return;
            }

            var payload = (JObject)_payload.DeepClone();
            try
            {
                payload["rel"] = PathUtilities.MakeRelative((string)payload["path"], WorkspaceService.Instance.GetRoot());
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                payload["rel"] = payload["path"];
            }

            ClaudeCommands.RunInClaude(control =>
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                control.SendCommand("quickAction", payload);
            });
        }

        public bool TryGetTelemetryId(out Guid telemetryId)
        {
            telemetryId = Guid.Empty;
            return false;
        }

        public void Dispose()
        {
        }
    }
}
