// Tells ordinary code such as `password: z.string().min(8)` from a credential.
// It fails closed. A value counts as code only if all of it reads as code, and then
// every quoted string in the expression is still checked, so a fallback such as
// `os.getenv("DB_PASSWORD", "<literal>")` stays blocked.

// Both limits keep the scan linear: each label reads a bounded slice.
const MAX_VALUE_LENGTH = 256;
const MAX_EXPRESSION_LENGTH = 1024;

const lookupPattern =
  /^(?:get\w*|env|environ|fetch\w*|var|header|param|cookie|input|query\w*|read\w*|load\w*|lookup|resolve|locator|find\w*|prompt|t|tr|i18n)$/i;
const valueHolderPattern =
  /^(?:default\w*|fallback|initial\w*|value|prefault|catch|or\w*|from\w*|new|\w*secret\w*|\w*password|\w*token|\w*key)$/i;
const descriptiveKeyPattern =
  /^(?:id|name|type|class|className|label|title|placeholder|autocomplete|message|error|description|help\w*|hint|encoding|algorithm|method|role|variant|column|comment)$/i;

const environmentNamePattern =
  /^(?=\w*(?:KEY|TOKEN|SECRET|PASS|PWD|OTP))[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const algorithmPattern =
  /^(?:base(?:32|64)(?:url)?|utf-?(?:8|16)|(?:hmac-?)?sha-?\d{1,3}(?:-\d{3})?|aes-?\d{3}(?:-[a-z]{3})?|argon2(?:id?|d)?|pbkdf2\w*|latin1|ed25519)$/i;
const mediaTypePattern =
  /^(?:application|text|image|audio|video|font|multipart)\/[\w.+*-]+$/i;
const plainUrlPattern = /^[a-z][a-z+.-]*:\/\/[^\s@?#]*$/i;
const plainNamePattern = /^[#.[]?[A-Za-z][A-Za-z_.:/=[\]-]*$/;
const filePathPattern =
  /^(?:\.{1,2}|\/[a-z][\w.-]*)(?:\/[a-z][\w.-]*)+$/;
const regularExpressionPattern =
  /^(?:\/|\^).*(?:\(\?[=!:]|\[[^\]]*(?:[aA]-[zZ]|0-9)|\\[dwsDWS](?:[\]{+*)]|\/$))/;
const templatePattern = /^\{\{[^{}]+\}\}$/;
const validationRulePattern =
  /^(?:[a-z_]+(?::[\w.]+)?\|)*(?:required|nullable|string|confirmed|(?:min|max):\d+)(?:\|[a-z_]+(?::[\w.]+)?)*$/;
const promptPlaceholderPattern =
  /^(?:your|insert|enter|replace)[-_ ][a-z_ -]*(?:key|token|secret|password)[a-z_ -]*$/i;

const interfaceNounPattern =
  /\b(?:passwords?|passphrase|tokens?|keys?|secrets?|codes?|credentials?|characters?)\b/i;
const interfaceVerbPattern =
  /\b(?:your|enter|must|should|required?|invalid|incorrect|wrong|missing|confirm|forgot|reset|match|short|long|weak|stronger|needs?|least|characters?|empty|expired|choose|provide|please|create|change)\b/i;
const countedWordPattern =
  /^(?:or|and|to|more|characters?|chars?|letters?|digits?|numbers?|symbols?|words?|seconds?|minutes?|hours?|days?|uppercase|lowercase|special)\b/i;

/**
 * Interface text such as "Password must be at least 8 characters". A number has to
 * count something, so a passphrase like "My secret horse 77" does not qualify.
 */
function isInterfaceText(value: string, needsBoth: boolean): boolean {
  const words = value.trim().split(" ");
  if (words.length < 2 || !/^[A-Z]/.test(words[0]!)) return false;
  const spelled = words.every((word, index) =>
    /^\(?\d{1,3}\+?\)?$/.test(word)
      ? countedWordPattern.test(words[index + 1] ?? "")
      : /^\(?[A-Za-z]+(?:['’][a-z]+)?[,.:;!?)…]*$/.test(word),
  );
  if (!spelled) return false;
  const noun = interfaceNounPattern.test(value);
  const verb = interfaceVerbPattern.test(value);
  return needsBoth ? noun && verb : noun || verb;
}

/** Text that is never a credential, wherever it is quoted. */
export function isHarmlessText(value: string): boolean {
  const text = value.trim();
  if (text.length < 8) return true;
  if (text.length > MAX_VALUE_LENGTH) return isInterfaceText(text, true);
  return (
    filePathPattern.test(text) ||
    regularExpressionPattern.test(text) ||
    templatePattern.test(text) ||
    validationRulePattern.test(text) ||
    promptPlaceholderPattern.test(text) ||
    /^[•●*]+$/.test(text) ||
    isInterfaceText(text, true)
  );
}

type Position = "name" | "value" | "other";

function isHarmlessArgument(
  value: string,
  position: Position,
  isPlaceholder: (value: string) => boolean,
): boolean {
  const text = value.trim();
  if (
    isHarmlessText(text) ||
    environmentNamePattern.test(text) ||
    algorithmPattern.test(text) ||
    mediaTypePattern.test(text) ||
    plainUrlPattern.test(text)
  ) {
    return true;
  }
  const isIdentifier = /^[A-Za-z_$][\w$.]*$/.test(text);
  if (position === "name") {
    return (
      isIdentifier ||
      plainNamePattern.test(text) ||
      isInterfaceText(text, false) ||
      isPlaceholder(text)
    );
  }
  // An identifier may be a password too ("Summer2024"), so outside a name position
  // it passes only without digits, and never where a default value goes.
  if (isIdentifier) {
    const fragment = isPlaceholder(`${text}-`);
    return fragment || (position === "other" && !/\d/.test(text));
  }
  return isPlaceholder(text) || (position === "other" && isInterfaceText(text, false));
}

/** Finds the end of a quoted string, or -1 if it does not close on its line. */
function closingQuote(text: string, start: number, limit: number): number {
  const quote = text[start]!;
  for (let index = start + 1; index < limit; index += 1) {
    const character = text[index]!;
    if (character === "\\") index += 1;
    else if (character === quote) return index;
    else if (character === "\n" && quote !== "`") return -1;
  }
  return -1;
}

/** Finds the end of a regular expression literal, or -1. */
function closingSlash(text: string, start: number, limit: number): number {
  let inClass = false;
  for (let index = start + 1; index < limit; index += 1) {
    const character = text[index]!;
    if (character === "\n") return -1;
    if (character === "\\") index += 1;
    else if (character === "[") inClass = true;
    else if (character === "]") inClass = false;
    else if (character === "/" && !inClass) return index;
  }
  return -1;
}

const wordPattern = /[\w$]+/y;
const continuationPattern =
  /\s*(?:\/\/[^\n]*\n\s*|#[^\n]*\n\s*)*(?=\??\.[A-Za-z_]|\|\||\?\?|&&|[?:+]\s|(?:or|and|if|else)\s)/y;

/**
 * Walks one expression from its start and checks every quoted string in it: call
 * arguments, chained calls on later lines, and fallbacks after `or`, `||` or `??`.
 */
function hasLiteralCredential(
  text: string,
  start: number,
  isPlaceholder: (value: string) => boolean,
): boolean {
  const limit = Math.min(text.length, start + MAX_EXPRESSION_LENGTH);
  const isWrapped = text[start] === "{";
  // The callee of each open bracket: "" for a list, "[" for a subscript.
  const callees: string[] = [];
  let word = "";
  let key = "";
  let previous = "";
  let argument = 0;
  const argumentCounts: number[] = [];

  for (let index = start; index < limit; index += 1) {
    const character = text[index]!;
    if (/[\w$]/.test(character)) {
      wordPattern.lastIndex = index;
      word = wordPattern.exec(text)![0];
      index += word.length - 1;
      previous = "w";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      // The quote around a whole snippet, as in Markdown: `password: z.string()`.
      if (callees.length === 0 && /[)\]}>]/.test(text[index - 1] ?? "")) return false;
      const end = closingQuote(text, index, limit);
      if (end < 0) continue;
      const literal = text.slice(index + 1, end);
      const isKey =
        (previous === "{" || previous === ",") && /^\s*:/.test(text.slice(end + 1, end + 9));
      if (!isKey) {
        const callee = callees.at(-1) ?? "";
        let position: Position = "other";
        if (key) {
          if (descriptiveKeyPattern.test(key)) position = "name";
          else if (valueHolderPattern.test(key)) position = "value";
        } else if (callee === "[") {
          position = "name";
        } else if (callees.length === 0 || valueHolderPattern.test(callee)) {
          position = "value";
        }
        if (!key && lookupPattern.test(callee)) {
          position = argument === 0 ? "name" : "value";
        }
        if (!isHarmlessArgument(literal, position, isPlaceholder)) return true;
      }
      word = isKey ? literal : "";
      previous = "s";
      index = end;
      continue;
    }
    if ("([{".includes(character)) {
      const isAttached = previous === "w" || previous === ")" || previous === ">";
      callees.push(character === "[" ? (isAttached ? "[" : "") : isAttached ? word : "");
      argumentCounts.push(argument);
      argument = 0;
      key = "";
      previous = character;
      continue;
    }
    if (")]}".includes(character)) {
      if (callees.length === 0) return false;
      callees.pop();
      argument = argumentCounts.pop()!;
      key = "";
      previous = ")";
      if (isWrapped && callees.length === 0) return false;
      continue;
    }
    if (character === "," || character === ";") {
      if (callees.length === 0) return false;
      argument += 1;
      key = "";
      previous = ",";
      continue;
    }
    if (character === "/" && text[index + 1] === "/" && previous !== ":") {
      while (index + 1 < limit && text[index + 1] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && ["(", ",", "[", "=", ":"].includes(previous)) {
      const end = closingSlash(text, index, limit);
      if (end > 0) index = end;
      previous = "s";
      continue;
    }
    if (character === "\n" && callees.length === 0) {
      continuationPattern.lastIndex = index;
      if (!continuationPattern.test(text)) return false;
      index = continuationPattern.lastIndex - 1;
      continue;
    }
    if (/\s/.test(character)) continue;
    if ((character === ":" || character === "=") && callees.length > 0) key = word;
    previous = character;
  }
  // An expression too long to finish checking is not known to be safe.
  return limit < text.length;
}

/** Random strings change between cases and digits far more often than names do. */
function readsAsNames(value: string): boolean {
  let letters = 0;
  let parts = 0;
  for (const word of value.match(/[A-Za-z0-9]+/g) ?? []) {
    const wordParts = word.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/g)!.length;
    if (word.length >= 6 && word.length / wordParts < 3) return false;
    letters += word.length;
    parts += wordParts;
  }
  return parts > 0 && letters / parts >= 2.2;
}

const columnTypePattern =
  /^(?:n?(?:var)?char|character|string|text|varbinary|binary|sa\.string|\w+field)$/i;
const leadingPattern = /^(?:==?!?|!!?|&|\*|[({[]{1,2}(?:\)=>)?(?:!|\.{3})?)?$/;
const joiningPattern =
  /^(?:(?:\(\)|\[\])?[)\]}>]{0,3}!?(?:\??\.|::|->)|[)\]>]{0,3}(?:=>|[=!]==?|\|\|?|&&|\?\??|=|:)[({[]{0,2}|[\])>]?[({[]{1,3}|<)(?:!|\.{3}|&|\*)?$/;
const trailingPattern = /^(?:\(\)|\[\])?[)\]}>]{0,4}(?:!|\??:|=>?)?<?[({[]{0,3}(?:\.{3})?$/;
// A call, a type, a comparison, or the closing brackets of a parameter list.
const codeShapePattern =
  /\w\(|\w\[\]|\.\w+\[$|^(?:[A-Z][a-z]\w+|list|dict|type)\[[A-Za-z]|^[A-Za-z][\w.]*<[A-Za-z{]|^(?:==?!?|!!?|[&*])[A-Za-z_][\w.]*[)}]*\{?$|^\{?[A-Za-z_][\w.]*[)}]+[:{]?$|^[({]+[A-Za-z_]\w*[):=]|\b(?:string|number|null|undefined|None)\b/;
const memberCallPattern = /(?:\.|::|->)\w+(?:<[\w.]+>)?[([]/;

function isCodeExpression(value: string, isEnvironmentFile: boolean): boolean {
  // A regular expression handed to a call: z.string().regex(/[A-Z]/).
  const pattern = value.indexOf("(/");
  if (pattern > 0) {
    return isCodeExpression(value.slice(0, pattern + 1), isEnvironmentFile);
  }
  const words = value.match(/[\w$]+/g);
  const punctuation = value.split(/[\w$]+/);
  if (
    words === null ||
    !codeShapePattern.test(value) ||
    /\(.*!$/.test(value) ||
    // A last "=" has to name an argument, as in TextInput(label="...").
    (value.endsWith("=") && !/\(\w+=$/.test(value)) ||
    !words.every((word) => /^(?:\$?[A-Za-z_]\w*|\d+)$/.test(word)) ||
    !leadingPattern.test(punctuation[0]!) ||
    !trailingPattern.test(punctuation.at(-1)!) ||
    !punctuation.slice(1, -1).every((part) => joiningPattern.test(part)) ||
    !readsAsNames(value)
  ) {
    return false;
  }
  if (memberCallPattern.test(value)) return true;
  // In a .env file, brackets are part of a literal value.
  if (isEnvironmentFile) return false;
  // A word with digits before a bracket, or a call with only a number, may be a
  // password, unless it is a column type such as String(128).
  if (/^\{?\w*\d\w*[)\]}]+[:{]?$/.test(value)) return false;
  const counted = /^(\w+)\(\d+\)+$/.exec(value);
  return !counted || columnTypePattern.test(counted[1]!);
}

const expressionPrefixPattern = /(?:new\s+)?/y;
const environmentReferencePattern =
  /^(?:\$env:\w+|%\w+%|%\(\w+\)s|:\w*(?:key|token|secret|pass|pwd|hash)\w*)[)}\]]*$/i;

/**
 * Reads the unquoted value at `start`. Returns undefined if it is not code, and
 * otherwise where its first run ends and whether a quoted credential is part of it.
 */
export function readCodeValue(
  text: string,
  start: number,
  assignment: string,
  isPlaceholder: (value: string) => boolean,
): { end: number; hasCredential: boolean } | undefined {
  expressionPrefixPattern.lastIndex = start;
  expressionPrefixPattern.test(text);
  const from = expressionPrefixPattern.lastIndex;
  const value = /^[^"'`\s,;]*/.exec(text.slice(from, from + MAX_VALUE_LENGTH))![0];
  if (value.length === 0 || value.length === MAX_VALUE_LENGTH) return undefined;
  const end = from + value.length;
  if (
    regularExpressionPattern.test(value) ||
    ((environmentReferencePattern.test(value) || filePathPattern.test(value)) &&
      readsAsNames(value))
  ) {
    return { end, hasCredential: false };
  }
  // Short callees such as env("NAME", "...") are checked too, and so is a schema
  // that starts on one line and chains its calls on the next.
  const isCall =
    /^[A-Za-z_]\w{0,5}\($/.test(value) ||
    (/^[A-Za-z_][\w.]*$/.test(value) &&
      /^[ \t]*\r?\n[ \t]*\??\.[A-Za-z_]/.test(text.slice(end, end + 100)));
  if (value.length < 8 && !isCall) return undefined;
  const isEnvironmentFile = /^[A-Z][A-Z0-9_]*=$/.test(assignment);
  if (!isCall && !isCodeExpression(value, isEnvironmentFile)) return undefined;
  return { end, hasCredential: hasLiteralCredential(text, from, isPlaceholder) };
}
