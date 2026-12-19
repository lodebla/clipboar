import { run } from "@tauri-apps/cli";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const output = await mkdtemp(join(tmpdir(), "clipboar-icons-"));
const args = ["icon", "src/assets/clipboar.svg", "--output", output];
try {
  await run(args);
  await run([...args, "--png", "16", "--png", "48"]);
  for (const file of ["32x32.png", "64x64.png", "128x128.png", "128x128@2x.png", "icon.png", "icon.ico", "icon.icns"]) {
    await copyFile(join(output, file), join("src-tauri/icons", file));
  }
  for (const size of [16, 48, 128]) {
    const file = `${size}x${size}.png`;
    await copyFile(join(output, file), join("src-bex/icons", `icon-${file}`));
  }
} finally {
  await rm(output, { recursive: true, force: true });
}
