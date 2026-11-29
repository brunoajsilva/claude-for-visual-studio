namespace ClaudeForVisualStudio.Services
{
    /// <summary>A context file added through the Context panel, and whether it is switched on.</summary>
    internal sealed class ContextEntry
    {
        public ContextEntry(string path, bool enabled)
        {
            Path = path;
            Enabled = enabled;
        }

        public string Path { get; }

        public bool Enabled { get; set; }
    }
}
