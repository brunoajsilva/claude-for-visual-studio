using System;
using System.Linq;
using System.Reflection;
using System.Runtime.ExceptionServices;
using System.Threading.Tasks;
using System.Windows;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.Shell;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using DrawingColor = System.Drawing.Color;

namespace ClaudeForVisualStudio.ToolWindow
{
    /// <summary>
    /// The WebView2 element of the tool window, in one of two flavours.
    /// <para>
    /// The classic <see cref="WebView2"/> is an HwndHost: a native window that always paints over WPF content,
    /// so panels that slide or pop over the tool window (an auto-hidden Solution Explorer, menus, tooltips)
    /// end up behind the page ("airspace"). <c>WebView2CompositionControl</c> renders the page into the WPF
    /// visual tree instead and has no such problem.
    /// </para>
    /// <para>
    /// The composition control only exists in WebView2 SDK 1.0.2646 and later. Visual Studio binding-redirects
    /// Microsoft.Web.WebView2.Wpf to the copy it ships, so the extension keeps compiling against an old SDK and
    /// looks the type up at runtime in the assembly actually loaded. Visual Studio versions that ship an older
    /// SDK get the classic control.
    /// </para>
    /// </summary>
    internal sealed class BrowserView : IDisposable
    {
        private const string CompositionTypeName = "Microsoft.Web.WebView2.Wpf.WebView2CompositionControl";

        private readonly WebView2 _classic;
        private readonly FrameworkElement _composition;
        private readonly PropertyInfo _compositionCore;
        private readonly PropertyInfo _compositionBackground;
        private readonly MethodInfo _compositionEnsure;

        private BrowserView(WebView2 classic)
        {
            _classic = classic;
            Element = classic;
        }

        private BrowserView(FrameworkElement composition, PropertyInfo core, PropertyInfo background, MethodInfo ensure)
        {
            _composition = composition;
            _compositionCore = core;
            _compositionBackground = background;
            _compositionEnsure = ensure;
            Element = composition;
        }

        /// <summary>The WPF element to put in the layout.</summary>
        public FrameworkElement Element { get; }

        /// <summary>True when the page is rendered into the WPF visual tree (no airspace problem).</summary>
        public bool IsComposited => _composition != null;

        public CoreWebView2 CoreWebView2 =>
            _classic != null ? _classic.CoreWebView2 : (CoreWebView2)_compositionCore.GetValue(_composition);

        public DrawingColor DefaultBackgroundColor
        {
            set
            {
                if (_classic != null)
                {
                    _classic.DefaultBackgroundColor = value;
                }
                else
                {
                    _compositionBackground?.SetValue(_composition, value);
                }
            }
        }

        /// <summary>Creates the composition control when asked and available, the classic control otherwise.</summary>
        public static BrowserView Create(bool preferComposition)
        {
            if (preferComposition)
            {
                try
                {
                    var composition = TryCreateComposition();
                    if (composition != null)
                    {
                        return composition;
                    }
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    ActivityLog.LogWarning("ClaudeForVisualStudio", "WebView2CompositionControl unavailable, using WebView2: " + ex);
                }
            }

            return CreateClassic();
        }

        public static BrowserView CreateClassic() => new BrowserView(new WebView2());

        public Task EnsureCoreWebView2Async(CoreWebView2Environment environment)
        {
            if (_classic != null)
            {
                return _classic.EnsureCoreWebView2Async(environment);
            }

            // EnsureCoreWebView2Async(CoreWebView2Environment environment = null, CoreWebView2ControllerOptions options = null)
            var arguments = new object[_compositionEnsure.GetParameters().Length];
            arguments[0] = environment;
            try
            {
                return (Task)_compositionEnsure.Invoke(_composition, arguments);
            }
            catch (TargetInvocationException ex) when (ex.InnerException != null)
            {
                ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
                throw;
            }
        }

        /// <summary>
        /// Whether keyboard input currently goes to the page. The classic control is checked through Win32 focus
        /// (its native child windows); the composition control is an ordinary WPF element.
        /// </summary>
        public bool HasKeyboardFocus()
        {
            if (CoreWebView2 == null)
            {
                return false;
            }

            if (_composition != null)
            {
                return _composition.IsKeyboardFocusWithin;
            }

            var focused = NativeMethods.GetFocus();
            var host = _classic.Handle;
            return focused != IntPtr.Zero && host != IntPtr.Zero && (focused == host || NativeMethods.IsChild(host, focused));
        }

        /// <summary>Moves keyboard focus into the page.</summary>
        public void Focus()
        {
            if (_classic != null)
            {
                _classic.Focus();
            }
            else
            {
                _composition.Focus();
            }
        }

        public void Dispose() => ((IDisposable)Element).Dispose();

        private static BrowserView TryCreateComposition()
        {
            // The assembly that is really loaded, after Visual Studio's binding redirect.
            var type = typeof(WebView2).Assembly.GetType(CompositionTypeName, throwOnError: false);
            if (type == null || !typeof(FrameworkElement).IsAssignableFrom(type) || !typeof(IDisposable).IsAssignableFrom(type))
            {
                return null;
            }

            var core = type.GetProperty("CoreWebView2", typeof(CoreWebView2));
            var background = type.GetProperty("DefaultBackgroundColor", typeof(DrawingColor));
            var ensure = type.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                .Where(m => m.Name == "EnsureCoreWebView2Async" && typeof(Task).IsAssignableFrom(m.ReturnType))
                .Where(m =>
                {
                    var parameters = m.GetParameters();
                    return parameters.Length > 0
                        && parameters[0].ParameterType == typeof(CoreWebView2Environment)
                        && parameters.Skip(1).All(p => !p.ParameterType.IsValueType);
                })
                .OrderBy(m => m.GetParameters().Length)
                .FirstOrDefault();
            if (core == null || ensure == null)
            {
                return null;
            }

            var element = (FrameworkElement)Activator.CreateInstance(type);
            return new BrowserView(element, core, background, ensure);
        }
    }
}
