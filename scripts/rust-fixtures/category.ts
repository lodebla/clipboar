import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseCategoryRule } from "../../src/shared/category-rule";
import { identifyCategory } from "../../src/shared/category-engine";
import { detectLanguage } from "../../src/shared/code-detector";
import { detectColor } from "../../src/shared/color-detector";
export async function generateCategory(outputRoot: string): Promise<void> {
  const rule = {
    id: "rule-1",
    name: " Name ",
    regex: "hello",
    flags: "g",
    targetCategory: "custom",
    customCategoryName: " My category ",
    exclusive: true,
  };
  const rules = [
    rule,
    { ...rule, regex: "(?<=a)(b)\\1", flags: "i" },
    { ...rule, regex: "\\p{L}+", flags: "u" },
    { ...rule, regex: "(?<word>x)\\k<word>", flags: "d" },
    { ...rule, regex: "(", flags: "" },
    { ...rule, flags: "ii" },
    { ...rule, flags: "v" },
    { ...rule, targetCategory: "file" },
    { ...rule, id: " " },
    { ...rule, targetCategory: "custom", customCategoryName: " " },
    { ...rule, targetCategory: "text", extra: "ignored" },
    { ...rule, targetCategory: "text", customCategoryName: null },
    { ...rule, targetCategory: "text", customCategoryName: false },
    { ...rule, targetCategory: "text", customCategoryName: 9 },
  ];
  const contents = [
    "",
    "hello world",
    "https://example.com/a",
    "www.example.com",
    "data:image/webp;base64,AA==",
    "const x = 1; console.log(x)",
    "interface Foo { readonly x: string; }",
    "def hello(x):\n  print(x)",
    "package main\nfunc main() {}",
    "pub struct Point {}\nfn main() { let mut x=1; }",
    "public class Foo { public static void main() {} }",
    "#include <iostream>\nint main() {std::cout << 1;}",
    "SELECT name FROM users JOIN other ON x=y",
    '{"hello":42}',
    "short",
  ];
  const colors = [
    "#abc",
    "#1234",
    "#ABCDEF",
    "#12345678",
    "rgb(1,2,255)",
    "rgba(100%, 0%, 1%, 50%)",
    "hsl(360 100% 50% / .5)",
    "rgb(256 0 0)",
    "rgb(1 2% 3)",
    "hsl(5% 10% 20%)",
    "rgba(1 2 3 / 1.1)",
    "rgba(1,2,3,4,5)",
    "red",
    " #abc ",
    "rgb(1 2 3)",
    "rgb(-1 2 3)",
    "rgb(1. 2 3)",
  ];
  // Node's pinned Unicode data includes these scripts; older embedded engines must not reject them.
  const unicode = (
    [
      ["\\p{Script=Tai_Yo}+", "\u{1e6c0}"],
      ["\\p{L}+", "\u{1e6c0}"],
      ["\\p{L}+", "\u{10d50}"],
      ["\\p{Script=Tulu_Tigalari}+", "\u{11380}"],
    ] as const
  ).map(([regex, content]) => {
    const custom = { ...rule, regex, flags: "u" };
    return {
      rule: custom,
      content,
      result: identifyCategory(content, [custom]),
    };
  });
  await mkdir(path.join(outputRoot, "ipc-settings-category"), {
    recursive: true,
  });
  await writeFile(
    path.join(outputRoot, "ipc-settings-category/category.json"),
    JSON.stringify(
      {
        rules: rules.map((input) => ({
          input,
          result: parseCategoryRule(input),
        })),
        content: contents.map((content) => ({
          content,
          language: detectLanguage(content),
          category: identifyCategory(content),
          customCategory: identifyCategory(content, [rule]),
        })),
        repeated: [0, 1, 2].map(() => identifyCategory("hello", [rule])),
        colors: colors.map((input) => ({
          input,
          result: detectColor(input) !== null,
        })),
        unicode,
      },
      null,
      2,
    ) + "\n",
  );
}
