import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCAN_DIRS = ["src", "scripts", "tests"] as const;

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  let entries: readonly import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "fixtures" || entry.name === "node_modules") {
        continue;
      }
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function lineNumberOf(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function getRelativePackageDir(relFile: string): string | undefined {
  const normalized = relFile.split(path.sep).join("/");
  const match = normalized.match(/^src\/([^/]+)\//);
  return match?.[1];
}

function getTestTargetPackageDir(relFile: string): string | undefined {
  const normalized = relFile.split(path.sep).join("/");
  const match = normalized.match(/^tests\/([^/]+)\//);
  return match?.[1];
}

function resolveRelativeTarget(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const withoutJs = specifier.replace(/\.js$/, ".ts");
  const resolved = path.resolve(path.dirname(fromFile), withoutJs);
  return path.relative(ROOT_DIR, resolved).split(path.sep).join("/");
}

function isSchemaParseCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) {
    return false;
  }
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr)) {
    return false;
  }
  const method = expr.name.text;
  if (method !== "parse" && method !== "safeParse") {
    return false;
  }
  const targetText = expr.expression.getText();
  return targetText.endsWith("Schema");
}

function checkForbiddenComments(
  relFile: string,
  text: string,
  sourceFile: ts.SourceFile,
  violations: Violation[],
): void {
  const forbiddenRe = /@ts-expect-error|@ts-ignore|biome-ignore/g;
  for (const match of text.matchAll(forbiddenRe)) {
    const index = match.index ?? 0;
    // Allow string literals inside the architecture checker itself
    if (relFile === "scripts/check/architecture.ts") {
      continue;
    }
    violations.push({
      file: relFile,
      line: lineNumberOf(sourceFile, index),
      message: `Forbidden suppression comment "${match[0]}"`,
    });
  }
}

function checkImportRule(
  absFile: string,
  relFile: string,
  specifier: string,
  node: ts.Node,
  sourceFile: ts.SourceFile,
  violations: Violation[],
): void {
  const normalizedRel = relFile.split(path.sep).join("/");
  const line = lineNumberOf(sourceFile, node.getStart(sourceFile));

  // Core purity: no node:* imports in src/core/
  if (normalizedRel.startsWith("src/core/") && specifier.startsWith("node:")) {
    violations.push({
      file: normalizedRel,
      line,
      message: `Core module must stay I/O-free; disallowed import "${specifier}"`,
    });
    return;
  }

  const targetRel = resolveRelativeTarget(absFile, specifier);
  if (!targetRel) {
    return;
  }

  // Production code must never import scripts/ or tests/
  if (
    normalizedRel.startsWith("src/") &&
    (targetRel.startsWith("scripts/") || targetRel.startsWith("tests/"))
  ) {
    violations.push({
      file: normalizedRel,
      line,
      message: `Production module cannot depend on "${targetRel}"`,
    });
  }

  // Dependency direction: src/core/ cannot import src/adapters/ or src/index.ts
  if (
    normalizedRel.startsWith("src/core/") &&
    (targetRel.startsWith("src/adapters/") || targetRel === "src/index.ts")
  ) {
    violations.push({
      file: normalizedRel,
      line,
      message: `src/core/ cannot depend on "${targetRel}"`,
    });
  }

  // _-prefixed module privacy
  const targetBase = path.basename(targetRel);
  if (targetBase.startsWith("_")) {
    const targetPkg = getRelativePackageDir(targetRel);
    const sourcePkg = getRelativePackageDir(normalizedRel);
    const testTargetPkg = getTestTargetPackageDir(normalizedRel);
    const allowed =
      (targetPkg !== undefined && sourcePkg === targetPkg) ||
      (targetPkg !== undefined && testTargetPkg === targetPkg);
    if (!allowed) {
      violations.push({
        file: normalizedRel,
        line,
        message: `Cannot import private module "${targetRel}" from "${normalizedRel}"`,
      });
    }
  }
}

function checkFile(absFile: string, violations: Violation[]): void {
  const relFile = path.relative(ROOT_DIR, absFile).split(path.sep).join("/");
  const text = readFileSync(absFile, "utf8");
  const sourceFile = ts.createSourceFile(absFile, text, ts.ScriptTarget.ES2024, true);

  checkForbiddenComments(relFile, text, sourceFile, violations);

  const visit = (node: ts.Node): void => {
    // 1. Static imports & re-exports
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkImportRule(absFile, relFile, node.moduleSpecifier.text, node, sourceFile, violations);
    }

    // 2. Dynamic import("...")
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        checkImportRule(absFile, relFile, arg.text, node, sourceFile, violations);
      }
    }

    // 3. Disallow lowercase `object` type
    if (node.kind === ts.SyntaxKind.ObjectKeyword) {
      violations.push({
        file: relFile,
        line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
        message: 'Disallowed lowercase "object" type; use a concrete interface or type',
      });
    }

    // 4. Disallow `as Type` (except `as const`) and angle-bracket assertions
    if (ts.isAsExpression(node)) {
      const isConst =
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === "const";
      if (!isConst) {
        violations.push({
          file: relFile,
          line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
          message: 'Disallowed "as Type" assertion; use narrowing, satisfies, or Zod parsing',
        });
      }
    }
    if (ts.isTypeAssertionExpression(node)) {
      violations.push({
        file: relFile,
        line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
        message: "Disallowed angle-bracket type assertion",
      });
    }

    // 5. Disallow z.unknown()
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "z" &&
      node.expression.name.text === "unknown"
    ) {
      violations.push({
        file: relFile,
        line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
        message: "Disallowed z.unknown(); define a concrete schema instead",
      });
    }

    // 6. Immediate validation of JSON.parse(...)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "JSON" &&
      node.expression.name.text === "parse"
    ) {
      const parent = node.parent;
      const directlyParsed = parent !== undefined && isSchemaParseCall(parent);
      if (!directlyParsed) {
        violations.push({
          file: relFile,
          line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
          message:
            "JSON.parse() result must be immediately validated with a *Schema.parse/safeParse call",
        });
      }
    }

    // 7. Disallow `unknown` type outside boundary parser parameters and catch clauses
    if (node.kind === ts.SyntaxKind.UnknownKeyword) {
      const parent = node.parent;
      const isParam = parent !== undefined && ts.isParameter(parent);
      const isCatch =
        parent !== undefined &&
        ts.isVariableDeclaration(parent) &&
        parent.parent !== undefined &&
        ts.isCatchClause(parent.parent);
      if (!isParam && !isCatch) {
        violations.push({
          file: relFile,
          line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
          message:
            'Disallowed "unknown" type outside boundary input parameter; parse immediately with a concrete Zod schema',
        });
      }
    }

    // 8. Core purity: disallow direct `fetch` or `process` global access in src/core/
    if (
      relFile.startsWith("src/core/") &&
      ts.isIdentifier(node) &&
      (node.text === "fetch" || node.text === "process")
    ) {
      const parent = node.parent;
      const isPropertyName =
        parent !== undefined &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node) ||
          (ts.isImportSpecifier(parent) && parent.name === node));
      if (!isPropertyName) {
        violations.push({
          file: relFile,
          line: lineNumberOf(sourceFile, node.getStart(sourceFile)),
          message: `Core module must stay I/O-free; disallowed global "${node.text}" reference`,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

function main(): void {
  const violations: Violation[] = [];
  let filesScanned = 0;
  for (const dir of SCAN_DIRS) {
    for (const file of collectTsFiles(path.join(ROOT_DIR, dir))) {
      filesScanned += 1;
      checkFile(file, violations);
    }
  }

  if (filesScanned === 0) {
    process.stderr.write("Architecture check failed: scanned 0 TypeScript files.\n");
    process.exit(1);
  }

  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`${v.file}:${v.line}: ${v.message}\n`);
    }
    process.stderr.write(
      `\nArchitecture check failed with ${violations.length} violation(s) across ${filesScanned} files.\n`,
    );
    process.exit(1);
  }

  process.stdout.write(`Architecture check passed (${filesScanned} files scanned).\n`);
}

main();
