// Generates the Atom feed that Visual Studio reads as a private extension gallery.
// Installed copies of the extension register this feed (see Gallery.pkgdef), so Visual Studio
// offers each new release as an update, the same way it does for Marketplace extensions.
//
// Usage: node tools/make-gallery-feed.mjs --version 1.0.42 --vsix-url <url> --icon-url <url> --out site/feed.xml
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith('--') ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []));
for (const required of ['version', 'vsix-url', 'out']) {
  if (!args[required]) {
    console.error(`Missing --${required}`);
    process.exit(2);
  }
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = readFileSync(join(root, 'src', 'ClaudeForVisualStudio', 'source.extension.vsixmanifest'), 'utf8');
const identity = manifest.match(/<Identity\s[^>]*>/)[0];
const attribute = (name) => identity.match(new RegExp(`${name}="([^"]*)"`))[1];
const element = (name) => manifest.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))[1].trim();

const escapeXml = (text) => text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const id = attribute('Id');
const publisher = attribute('Publisher');
const name = element('DisplayName');
const description = element('Description');
const now = new Date().toISOString();
const icon = args['icon-url'] ? `\n    <link rel="icon" href="${escapeXml(args['icon-url'])}" />` : '';

const feed = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title type="text">${escapeXml(name)}</title>
  <id>uuid:${escapeXml(id)}:feed</id>
  <updated>${now}</updated>
  <entry>
    <id>${escapeXml(id)}</id>
    <title type="text">${escapeXml(name)}</title>
    <summary type="text">${escapeXml(description)}</summary>
    <published>${now}</published>
    <updated>${now}</updated>
    <author><name>${escapeXml(publisher)}</name></author>
    <content type="application/octet-stream" src="${escapeXml(args['vsix-url'])}" />${icon}
    <Vsix xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://schemas.microsoft.com/developer/vsx-syndication-schema/2010">
      <Id>${escapeXml(id)}</Id>
      <Version>${escapeXml(args.version)}</Version>
      <References />
      <Rating xsi:nil="true" />
      <RatingCount xsi:nil="true" />
      <DownloadCount xsi:nil="true" />
    </Vsix>
  </entry>
</feed>
`;

mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, feed);
console.log(`Wrote ${args.out} for ${id} ${args.version}`);
