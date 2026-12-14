/**
 * Strip UTF-8 BOM, JSONC comments (`//` and `/* ... *\/`), and trailing commas
 * before `}` or `]` without altering string literal contents.
 */
export function stripJsonc(raw: string): string {
  const input = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const withoutComments = stripComments(input);
  return stripTrailingCommas(withoutComments);
}

function stripComments(input: string): string {
  let out = "";
  let index = 0;
  let inString = false;
  let escaped = false;

  while (index < input.length) {
    const ch = input[index];
    const next = input[index + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      index += 2;
      while (index < input.length && input[index] !== "\n" && input[index] !== "\r") {
        index += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      index += 2;
      while (index < input.length) {
        if (input[index] === "*" && input[index + 1] === "/") {
          index += 2;
          break;
        }
        if (input[index] === "\n" || input[index] === "\r") {
          out += input[index];
        }
        index += 1;
      }
      continue;
    }

    out += ch;
    index += 1;
  }

  return out;
}

function stripTrailingCommas(input: string): string {
  let out = "";
  let index = 0;
  let inString = false;
  let escaped = false;

  while (index < input.length) {
    const ch = input[index];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === ",") {
      let lookahead = index + 1;
      while (
        lookahead < input.length &&
        (input[lookahead] === " " ||
          input[lookahead] === "\t" ||
          input[lookahead] === "\n" ||
          input[lookahead] === "\r")
      ) {
        lookahead += 1;
      }
      const nextToken = input[lookahead];
      if (nextToken === "}" || nextToken === "]") {
        index += 1;
        continue;
      }
    }

    out += ch;
    index += 1;
  }

  return out;
}
