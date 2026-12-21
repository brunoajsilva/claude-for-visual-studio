using System;
using System.IO;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>Path helpers shared by the services.</summary>
    internal static class PathUtilities
    {
        /// <summary>Path relative to <paramref name="root"/> when it is inside it; otherwise the path unchanged.</summary>
        public static string MakeRelative(string path, string root)
        {
            if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(root))
            {
                return path;
            }

            var prefix = root.TrimEnd('\\', '/') + "\\";
            return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? path.Substring(prefix.Length) : path;
        }

        /// <summary>Absolute Windows path for a path that may be relative to <paramref name="baseDirectory"/> or use forward slashes.</summary>
        public static string Resolve(string path, string baseDirectory)
        {
            if (string.IsNullOrEmpty(path))
            {
                return path;
            }

            path = path.Replace('/', '\\');
            if (path.StartsWith("\\\\?\\", StringComparison.Ordinal))
            {
                path = path.Substring(4);
            }

            if (Path.IsPathRooted(path) || string.IsNullOrEmpty(baseDirectory))
            {
                return path;
            }

            return Path.GetFullPath(Path.Combine(baseDirectory, path));
        }

        /// <summary>
        /// True for a path on a network server other than the one <paramref name="trustedPath"/> is on. Windows signs in to
        /// the server as soon as such a path is touched, even by File.Exists, so a path that comes from a repository or from
        /// the conversation could send the user's credentials to a stranger.
        /// </summary>
        public static bool IsForeignNetworkPath(string path, string trustedPath)
        {
            var server = NetworkServer(path);
            return server != null
                && (server == "?" || server == "." || !string.Equals(server, NetworkServer(trustedPath), StringComparison.OrdinalIgnoreCase));
        }

        /// <summary>"server" for \\server\share\..., "?" or "." for device paths, null for a local path.</summary>
        private static string NetworkServer(string path)
        {
            path = path?.Trim().Replace('/', '\\');
            return path != null && path.StartsWith("\\\\", StringComparison.Ordinal) ? path.TrimStart('\\').Split('\\')[0] : null;
        }

        /// <summary>Path with forward slashes, as shown to Claude and in the UI.</summary>
        public static string ToDisplay(string path) => path?.Replace('\\', '/');
    }
}
