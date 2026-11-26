using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Result of a Visual Studio tool call. <see cref="Text"/> is what Claude reads;
    /// <see cref="Data"/> carries structured details for the UI (for example build errors to list).
    /// </summary>
    internal sealed class IdeToolResult
    {
        private IdeToolResult(string text, bool isError, JObject data)
        {
            Text = text;
            IsError = isError;
            Data = data;
        }

        public string Text { get; }

        public bool IsError { get; }

        public JObject Data { get; }

        public static IdeToolResult Success(string text, JObject data = null) => new IdeToolResult(text, false, data);

        public static IdeToolResult Failure(string text, JObject data = null) => new IdeToolResult(text, true, data);

        public JObject ToJson() => new JObject { ["text"] = Text, ["isError"] = IsError, ["data"] = Data };
    }
}
