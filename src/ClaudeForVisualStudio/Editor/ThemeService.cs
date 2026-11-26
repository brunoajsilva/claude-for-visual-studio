using System;
using System.Collections.Generic;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Newtonsoft.Json.Linq;
using DrawingColor = System.Drawing.Color;

namespace ClaudeForVisualStudio.Editor
{
    /// <summary>Colors of the current Visual Studio theme, passed to the web UI as CSS variables (--vs-*).</summary>
    internal sealed class Theme
    {
        public Theme(DrawingColor background, bool isDark, IReadOnlyDictionary<string, string> variables)
        {
            Background = background;
            IsDark = isDark;
            Variables = variables;
        }

        public DrawingColor Background { get; }

        public bool IsDark { get; }

        public IReadOnlyDictionary<string, string> Variables { get; }

        public JObject ToJson()
        {
            var variables = new JObject();
            foreach (var pair in Variables)
            {
                variables[pair.Key] = pair.Value;
            }

            return new JObject { ["dark"] = IsDark, ["vars"] = variables };
        }
    }

    /// <summary>Reads the theme colors and reports theme changes.</summary>
    internal static class ThemeService
    {
        private static bool _listening;

        /// <summary>Raised when the user switches the Visual Studio theme.</summary>
        public static event Action<Theme> Changed;

        public static void Start()
        {
            if (_listening)
            {
                return;
            }

            _listening = true;
            VSColorTheme.ThemeChanged += e => Changed?.Invoke(GetCurrent());
        }

        public static Theme GetCurrent()
        {
            var background = Get(EnvironmentColors.ToolWindowBackgroundColorKey, DrawingColor.FromArgb(31, 31, 31));
            var foreground = Get(EnvironmentColors.ToolWindowTextColorKey, DrawingColor.FromArgb(230, 230, 230));
            var isDark = Luminance(background) < 0.5;

            var variables = new Dictionary<string, string>
            {
                ["--vs-bg"] = Hex(background),
                ["--vs-fg"] = Hex(foreground),
                ["--vs-muted"] = Hex(Get(EnvironmentColors.SystemGrayTextColorKey, Mix(foreground, background, 0.45))),
                ["--vs-border"] = Hex(Get(EnvironmentColors.ToolWindowBorderColorKey, Mix(foreground, background, 0.82))),
                ["--vs-accent"] = Hex(Get(EnvironmentColors.SystemHighlightColorKey, isDark ? DrawingColor.FromArgb(55, 148, 255) : DrawingColor.FromArgb(0, 95, 184))),
                ["--vs-accent-fg"] = Hex(Get(EnvironmentColors.SystemHighlightTextColorKey, DrawingColor.White)),
                ["--vs-input-bg"] = Hex(Get(EnvironmentColors.ComboBoxBackgroundColorKey, Mix(foreground, background, isDark ? 0.94 : 1.0))),
                ["--vs-input-border"] = Hex(Get(EnvironmentColors.ComboBoxBorderColorKey, Mix(foreground, background, 0.75))),
                ["--vs-hover"] = Hex(Get(EnvironmentColors.CommandBarMouseOverBackgroundBeginColorKey, Mix(foreground, background, 0.92))),
                ["--vs-button-bg"] = Hex(Get(CommonControlsColors.ButtonColorKey, Mix(foreground, background, 0.88))),
                ["--vs-button-fg"] = Hex(Get(CommonControlsColors.ButtonTextColorKey, foreground)),
                ["--vs-code-bg"] = Hex(isDark ? Mix(DrawingColor.Black, background, 0.82) : Mix(DrawingColor.White, background, 0.6)),
            };

            return new Theme(background, isDark, variables);
        }

        private static DrawingColor Get(ThemeResourceKey key, DrawingColor fallback)
        {
            try
            {
                var color = VSColorTheme.GetThemedColor(key);
                return color.A == 0 ? fallback : color;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return fallback; // the color service is not ready (early startup or shutdown)
            }
        }

        private static double Luminance(DrawingColor c) => ((0.2126 * c.R) + (0.7152 * c.G) + (0.0722 * c.B)) / 255.0;

        /// <summary>Blends <paramref name="a"/> towards <paramref name="b"/>; <paramref name="weightOfB"/> goes from 0 to 1.</summary>
        private static DrawingColor Mix(DrawingColor a, DrawingColor b, double weightOfB) =>
            DrawingColor.FromArgb(
                255,
                (int)(a.R + ((b.R - a.R) * weightOfB)),
                (int)(a.G + ((b.G - a.G) * weightOfB)),
                (int)(a.B + ((b.B - a.B) * weightOfB)));

        private static string Hex(DrawingColor c) => $"#{c.R:x2}{c.G:x2}{c.B:x2}";
    }
}
