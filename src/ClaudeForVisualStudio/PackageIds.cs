using System;

namespace ClaudeForVisualStudio
{
    /// <summary>GUIDs shared with ClaudeForVisualStudio.vsct. They must match the symbols there.</summary>
    internal static class PackageGuids
    {
        public const string PackageString = "7f27dd46-ffeb-4b97-94b0-82de62a52f41";
        public const string CommandSetString = "f38a6bd1-a12c-4da7-9dac-dfdfc0eeb22f";
        public const string ToolWindowString = "85fb20f9-580a-4564-b7b6-c3492357ec6e";

        public static readonly Guid Package = new Guid(PackageString);
        public static readonly Guid CommandSet = new Guid(CommandSetString);
    }

    /// <summary>Command IDs shared with ClaudeForVisualStudio.vsct. They must match the symbols there.</summary>
    internal static class PackageIds
    {
        public const int OpenClaude = 0x0100;
        public const int NewSession = 0x0101;
        public const int NewWorktreeSession = 0x0102;
        public const int ShowAgents = 0x0103;
        public const int AskAboutSelection = 0x0104;
        public const int FixBuildErrors = 0x0105;
        public const int ShowHistory = 0x0106;
        public const int ExplainException = 0x0107;
        public const int CommitAndPullRequest = 0x0108;
        public const int ManageContext = 0x0109;
    }
}
