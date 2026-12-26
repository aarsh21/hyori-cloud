import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { nativeArtifactVersions, patchNativeFrame } from "./native-frame-patch.ts";
import { expectSourceOrder, sourceIndex } from "./source-assertions.ts";

const patches = "tooling/artcraft/patches/native-host-v3";

async function inputs() {
  const bundle = await Bun.build({
    entrypoints: [`${patches}/host-entry.ts`],
    target: "browser",
    format: "esm",
    minify: true,
  });

  expect(bundle.success).toBe(true);
  expect(bundle.outputs).toHaveLength(1);

  return {
    imports: await readFile(`${patches}/native-imports.rs`),
    adapter: await readFile(`${patches}/native-adapter.rs`),
    frame: await readFile(`${patches}/native-frame.rs`),
    clock: await readFile(`${patches}/native-clock.rs`),
    hostJavaScript: Buffer.from(await bundle.outputs[0]!.arrayBuffer()),
  };
}

test("shared frame composition uses exact modified artifact identity without changing Cargo versions or locks", async () => {
  const authored = await inputs();

  for (const app of ["wordcraft", "gridcraft", "pdfcraft", "deckcraft"] as const) {
    const parent = app === "pdfcraft" ? "editing" : "app";
    const lock = Buffer.from("Synthetic unchanged lock witness");

    const source = new Map([
      ["Cargo.lock", lock],
      [`crates/ui-egui/src/${parent}/native_host.rs`, Buffer.from("pub struct NativeHostJob {}")],
    ]);

    const result = patchNativeFrame(source, app, authored);
    const web = `apps/${app}-web/src/native_host.rs`;
    expect(result.files.get(web)?.toString()).toContain(`"${nativeArtifactVersions[app]}"`);
    expect(result.files.get(web)?.toString()).toContain("pub struct NativeHostFrame");
    expect(result.files.get(web)?.toString()).toContain("pub trait NativeHostAdapter");
    expect(() =>
      execFileSync(
        "rustfmt",
        ["--edition", "2024", "--config", "skip_children=true", "--emit", "stdout"],
        {
          input: result.files.get(web),
          maxBuffer: 4 * 1024 * 1024,
        },
      ),
    ).not.toThrow();
    expect(result.files.get("Cargo.lock")).toBe(lock);
    expect(result.files.get(`apps/${app}-web/src/native_host/clock.rs`)).toBe(authored.clock);
    expect(result.files.get(`apps/${app}-web/hyori-native-host.js`)).toBe(authored.hostJavaScript);
    expect(result.files.has("hyori-native-host.js")).toBe(false);
    expect(result.changes).toHaveLength(3);
    expect(source.size).toBe(2);
    expect(() => patchNativeFrame(result.files, app, authored)).toThrow("Refusing to replace");
  }
});

test("shared frame refuses missing intent prerequisites and never uses keyboard or focus workarounds", async () => {
  const authored = await inputs();
  expect(() => patchNativeFrame(new Map(), "wordcraft", authored)).toThrow(
    "intent/job types first",
  );
  expect(authored.frame.toString()).not.toMatch(/KeyboardEvent|\.focus\(|\.run\("file\.save/);
  expectSourceOrder(
    authored.frame.toString(),
    "self.process_fences(app)?;",
    "self.process_ack(app)?;",
  );
});

test("source ordering keeps pending raw input fenced until a nondiscarded UI pass before manual capture", async () => {
  const authored = await inputs();
  const source = authored.frame.toString();

  const note = source.slice(
    sourceIndex(source, "pub fn note_input"),
    sourceIndex(source, "fn revision"),
  );

  expect(note).toContain(
    "self.input_pending |= !raw.events.is_empty() || !raw.dropped_files.is_empty();",
  );

  const logic = source.slice(
    sourceIndex(source, "pub fn after_logic"),
    sourceIndex(source, "pub fn after_ui"),
  );

  expectSourceOrder(logic, "if self.input_pending { return Ok(()) }", "self.process_capture(app)");
  const ui = source.slice(sourceIndex(source, "pub fn after_ui"));
  expectSourceOrder(
    ui,
    "if ctx.will_discard() { return Ok(()) }",
    "self.input_pending = false;",
    "self.process_capture(app)?;",
  );
  expect(source).not.toContain("self.host_dirty |= model.is_some_and");
  expect(source).toContain("self.host_dirty |= !save_as && snapshot.identity.dirty;");
});

test("document links open only http, https and mailto, in a new unrelated tab", async () => {
  const source = (await inputs()).frame.toString();
  const allowed = source.slice(sourceIndex(source, "fn allowed_url"));

  expect(allowed).toContain('"http" | "https" | "mailto"');
  expect(source).toContain('"noopener,noreferrer"');

  // Every pass strips OpenUrl before eframe sees it, including logic-only (hidden) ticks.
  const logic = source.slice(
    sourceIndex(source, "pub fn after_logic"),
    sourceIndex(source, "pub fn after_ui"),
  );

  const ui = source.slice(sourceIndex(source, "pub fn after_ui"));

  expect(logic).toContain("guard_urls(ctx);");
  expectSourceOrder(ui, "guard_urls(ctx);", "ctx.will_discard()");
});
