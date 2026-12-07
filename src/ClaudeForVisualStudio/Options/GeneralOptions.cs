using System.ComponentModel;
using Microsoft.VisualStudio.Shell;

namespace ClaudeForVisualStudio.Options
{
    /// <summary>Tools > Options > Claude Code > General.</summary>
    public class GeneralOptions : DialogPage
    {
        [Category("Claude Code CLI")]
        [DisplayName("Executable path")]
        [Description("Full path to claude.exe or claude.cmd. Leave empty to search automatically (PATH, ~/.local/bin and the global npm folder).")]
        public string ClaudePath { get; set; } = string.Empty;

        [Category("Claude Code CLI")]
        [DisplayName("Extra arguments")]
        [Description("Arguments added to every session, for example: --add-dir C:\\other\\folder")]
        public string ExtraArguments { get; set; } = string.Empty;

        [Category("Claude Code CLI")]
        [DisplayName("Discover models from the proxy")]
        [Description("When Claude Code runs through an LLM gateway (ANTHROPIC_BASE_URL), lists the models the gateway offers in the model picker, in addition to the Anthropic ones. The gateway must answer GET /v1/models within 3 seconds (set CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS for a slower one). Has no effect without a gateway. A CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY value in the environment or in Claude Code's settings files always wins over this setting.")]
        public bool DiscoverGatewayModels { get; set; } = true;

        [Category("Permissions")]
        [DisplayName("Allow \"Don't ask\" mode")]
        [Description("Shows the bypassPermissions mode in the picker. Claude can then edit files and run commands without asking. Use only on disposable machines or worktrees.")]
        public bool AllowBypassPermissions { get; set; }

        [Category("Permissions")]
        [DisplayName("Initial mode")]
        [Description("default (ask for approval), acceptEdits (accept edits) or plan (plan mode).")]
        public string DefaultPermissionMode { get; set; } = "default";

        [Category("Worktrees")]
        [DisplayName("Worktree folder")]
        [Description("Where to create the worktrees of isolated sessions. Empty = a sibling folder of the repository with the .claude-worktrees suffix.")]
        public string WorktreeRoot { get; set; } = string.Empty;

        [Category("Interface")]
        [DisplayName("WebView developer tools")]
        [Description("Enables F12 / Inspect in the Claude window (useful to debug the extension).")]
        public bool EnableDevTools { get; set; }

        [Category("Interface")]
        [DisplayName("Windows notifications")]
        [Description("When Visual Studio is in the background, shows a Windows notification when Claude finishes a task that took more than 20 seconds, asks for approval or has a question. The taskbar button flashes either way, and a hidden Claude window shows a dot in its tab.")]
        public bool ShowWindowsNotifications { get; set; } = true;

        [Category("Interface")]
        [DisplayName("Claude in Quick Actions (Ctrl+.)")]
        [Description("Adds Claude to the editor's light bulb: \"Fix with Claude\" and \"Explain with Claude\" on errors and warnings, and \"Explain\", \"Write tests\" and \"Ask Claude about this\" on a selection.")]
        public bool ShowQuickActions { get; set; } = true;

        [Category("Interface")]
        [DisplayName("Draw the page inside the Visual Studio layout")]
        [Description("Renders the Claude window as part of Visual Studio's layout, so windows that slide or pop over it (an auto-hidden Solution Explorer, menus, tooltips) appear on top as they should. Turn off if scrolling feels slow: the page then becomes a native window that always covers whatever slides over it. Visual Studio versions that ship a WebView2 SDK older than 1.0.2646 always use the native window. Takes effect after restarting Visual Studio.")]
        public bool UseCompositionRendering { get; set; } = true;

        [Category("Interface")]
        [DisplayName("Cold cache warning (tokens)")]
        [Description("When the prompt cache of a session has expired and its context is at least this many tokens, sending a message asks first, offering to compact the conversation: the next message would otherwise re-read the whole context at the full rate. 0 turns the warning off.")]
        public int ColdCacheWarningTokens { get; set; } = 50000;

        [Category("Updates")]
        [DisplayName("Check for updates")]
        [Description("When the Claude window opens (and every few hours while it is open), checks the extension's update feed on GitHub Pages and shows a banner when a newer version is available. Only the feed is downloaded; nothing is sent. Visual Studio's own update check (Extensions > Manage Extensions > Updates) works either way.")]
        public bool CheckForUpdates { get; set; } = true;
    }
}
