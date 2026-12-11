// A small, dependency-free VSIX archive for this local, no-dependencies extension.
// ZIP STORE entries are sufficient; no arbitrary workspace files are included.
const fs = require("node:fs");
const path = require("node:path");
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [filename, content] of entries) {
    const name = Buffer.from(filename), data = Buffer.from(content), crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    index.writeUInt16LE(20, 6);
    index.writeUInt16LE(0x21, 14);
    index.writeUInt32LE(crc, 16);
    index.writeUInt32LE(data.length, 20);
    index.writeUInt32LE(data.length, 24);
    index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE(offset, 42);
    local.push(header, name, data);
    central.push(index, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
function buildVsix(destination) {
  const manifest = fs.readFileSync(path.join(__dirname, "package.json"), "utf8");
  const pkg = JSON.parse(manifest);
  const xml = '<?xml version="1.0" encoding="utf-8"?>' +
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">' +
    '<Metadata><Identity Language="en-US" Id="' + pkg.name + '" Version="' + pkg.version + '" Publisher="' + pkg.publisher + '"/>' +
    '<DisplayName>Coreza Terminal Bridge</DisplayName><Description xml:space="preserve">Local Coreza service terminal integration.</Description>' +
    '<Categories>Other</Categories><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="' + pkg.engines.vscode + '"/>' +
    '<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/></Properties></Metadata>' +
    '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/>' +
    '<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets></PackageManifest>';
  const types = '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="json" ContentType="application/json"/><Default Extension="js" ContentType="application/javascript"/>' +
    '<Default Extension="vsixmanifest" ContentType="text/xml"/></Types>';
  fs.writeFileSync(destination, zip([
    ["[Content_Types].xml", types], ["extension.vsixmanifest", xml],
    ["extension/package.json", manifest], ["extension/extension.js", fs.readFileSync(path.join(__dirname, "extension.js"))],
    ["extension/process-ancestry.js", fs.readFileSync(path.join(__dirname, "process-ancestry.js"))],
  ]), { flag: "wx", mode: 0o600 });
}
if (require.main === module) {
  const directory = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "coreza-vsix-manual-"));
  const file = path.join(directory, "coreza-terminal-bridge.vsix");
  buildVsix(file);
  console.log("Install from VSIX in your current VS Code profile: " + file);
}
module.exports = { buildVsix, zip, crc32 };
