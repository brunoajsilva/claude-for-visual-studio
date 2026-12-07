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

        /// <summary>Characters of source Claude did not have to read or write thanks to this call (outline, refactors).</summary>
        public int AvoidedChars { get; private set; }

        public static IdeToolResult Success(string text, JObject data = null) => new IdeToolResult(text, false, data);

        public static IdeToolResult Failure(string text, JObject data = null) => new IdeToolResult(text, true, data);

        public static IdeToolResult Success((string Text, int AvoidedChars) result) =>
            new IdeToolResult(result.Text, false, null) { AvoidedChars = result.AvoidedChars };

        public JObject ToJson() => new JObject { ["text"] = Text, ["isError"] = IsError, ["data"] = Data, ["avoidedChars"] = AvoidedChars };
    }
}
