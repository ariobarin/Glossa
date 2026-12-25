import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import test from "node:test";
import { stringContainsRestrictedAuthenticationData } from "@glossa/protocol";

const blocks = stringContainsRestrictedAuthenticationData;

const ordinaryCode = [
  "password: z.string().min(8)",
  "password: z.string().min(8, { message: 'Too short' }),",
  `password: z\n  .string()\n  .min(8, "Password must be at least 8 characters")`,
  "password: z.string().regex(/[A-Z]/, 'Needs a capital')",
  `password: z.string().min(8).default("")`,
  ["const passwordHash = hashPassword(", "  password,", ");"].join("\n"),
  `password: Yup.string().required("Password is required"),`,
  "password = models.CharField(max_length=128)",
  `password = TextInput(label="Password", placeholder="Enter your password")`,
  `password: str = Field(..., min_length=8, description="The user's password")`,
  "password: Mapped[str] = mapped_column(String(128))",
  `passwordHash: varchar("password_hash", { length: 255 }).notNull()`,
  "const passwordHash = hashPassword(req.body.password);",
  "resetPasswordToken = crypto.randomBytes(32).toString('hex')",
  `api_key = os.environ["OPENAI_API_KEY"]`,
  `api_key=os.getenv("OPENAI_API_KEY", "")`,
  `API_KEY=os.getenv("OPENAI_API_KEY")`,
  `const clientSecret = readOptionalEnv(env, "GITHUB_CLIENT_SECRET");`,
  `const apiKey = req.headers.get("x-api-key");`,
  `const apiKey = req.headers["x-api-key"];`,
  `password: getSecret("prod-db-password")`,
  `const passwordInput = document.querySelector("#password-input");`,
  `passwordField = TextField({ id: "login-password", autoComplete: "new-password" })`,
  "client = connect(password=settings.db.password)",
  "login(name: string, password: string): Promise<void>",
  "function login(password: string){",
  ["declare const AuthTokensSchema: z.ZodObject<{", "}>"].join("\n"),
  "if (password===confirmation.password) return;",
  "$this->password = $request->input('password');",
  "let password: Option<SecretString>;",
  "<Login password={form.password} />",
  "UPDATE users SET password=:password WHERE id=:id",
  "const passwordPattern = /^(?=.*[a-z])(?=.*[0-9]).{8,}$/;",
  "PRIVATE_KEY_PATH=/etc/ssl/private/server.pem",
  `{ password: "Password must be at least 8 characters" }`,
  `passwordLabel = "Enter your password"`,
  "rootPath: /home/me/project",
  "FOOTPRINT=large-building",
  `slotProps: { input: "standard-text-field" }`,
];

// These are filled in at run time so this file holds no labeled secret itself.
const secret = ["hunter2", "Xk9", "vQ4"].join("-");
const passphrase = ["correct", "horse", "battery"].join("-");

test("does not block ordinary code that handles credentials", () => {
  for (const value of ordinaryCode) assert.equal(blocks(value), false, value);
  assert.equal(blocks(ordinaryCode.join("\n")), false);
});

test("blocks every shape that got past the first version of this check", () => {
  const digits = "1234" + "5678";
  for (const value of [
    `password=os.getenv("DB_PASSWORD", "${secret}")`,
    `password = os.environ.get('DB_PASSWORD', '${secret}')`,
    `password: z.string().default("${["Tr0ub4dor", "3x"].join("-")}")`,
    `password=SecretStr("${passphrase}")`,
    `DB_PASSWORD=${"Summer" + "2024"})`,
    `DB_PASSWORD=${"Tr0ub" + "4dor"}(3)`,
    `password: "${["My", "secret", "horse", "77"].join(" ")}"`,
    ...["SMSOTP=", "smsotp=", "userotp: "].map((label) => `${label}${digits}`),
    `userotp: "${digits}"`,
  ]) {
    assert.equal(blocks(value), true, value);
  }
});

test("checks every quoted argument, chained call, and fallback", () => {
  for (const template of [
    ["password = os.getenv(", `    "DB_PASSWORD",`, `    "<secret>",`, ")"].join("\n"),
    `password = config("DB_PASSWORD", default="<secret>")`,
    `password: env("DB_PASSWORD", "<secret>")`,
    `password: config.get<string>("db.password", "<secret>")`,
    `password: getSecret("DB", { fallback: "<secret>" })`,
    `password: z.string().min(8, "Password too short").default('<secret>')`,
    `password: z\n  .string() // don't log\n  .default("<secret>")`,
    `password: z.string().regex(/["')]/).default("<secret>")`,
    `password: z.object({ value: z.string().default("<secret>") })`,
    `password = new SecretStr("<secret>")`,
    ["password = SecretStr(", "<secret>", ")"].join("`"),
    `password: Buffer.from('<secret>', 'utf8')`,
    `password = os.getenv("DB_PASSWORD") or "<secret>"`,
    `password: config.get("db.password") ?? '<secret>'`,
    `password: config.get("db.password")\n  || '<secret>'`,
    `password: ENV.fetch("DB_PASSWORD") { "<secret>" }`,
    `password: hash(apiKey='<secret>')`,
  ]) {
    for (const literal of [secret, passphrase, "Summer" + "2024", "p@ss" + "w0rd!"]) {
      const value = template.replace("<secret>", literal);
      assert.equal(blocks(value), true, value);
    }
  }
  for (const value of [
    `password: z.string().default('x'), apiKey: '${secret}'`,
    `password: z.object({apiKey:'${secret}'})`,
    `passwordError: 'Password is required', password: '${secret}'`,
  ]) {
    assert.equal(blocks(value), true, value);
  }
});

test("blocks literals that look a little like code or interface text", () => {
  for (const literal of [
    "a6cAeVVbD4S(", "S(tyDJ27SaSz", "Tr0ub4dor(3)&", "w03ie4<mK<eho",
    "CXypwH64(qA(", "Summer(2024)", "Summer(2024)!", "CorrectHorse)",
  ]) {
    assert.equal(blocks(`DB_PASSWORD=${literal}\nDEBUG=1`), true, literal);
  }
  for (const literal of [
    "Summer2024!", "Password hunter2-Xk9", "Correct Horse Battery Staple",
    "Enter Sandman 77", "aB3.xY9kL$2#", "/9j/4AAQSkZJRgABAQ==",
  ]) {
    assert.equal(blocks(`password: ${JSON.stringify(literal)}`), true, literal);
  }
});

test("blocks one-time passwords but not words that contain the letters", () => {
  for (const label of [
    "otp", "OTP", "otpCode", "userOtp", "emailotp", "loginOTP", "smsOtpCode",
    "TOTP", "HOTP", "otpLatest", "rootPass", "rootPw", "rootPin",
  ]) {
    assert.equal(blocks(`${label}: "8842-1177"`), true, label);
  }
  for (const label of [
    "rootPath", "slotProps", "dotProduct", "screenshotPath", "spotPrice",
    "hotplug", "footprint", "FOOTPATH", "potpourri",
  ]) {
    assert.equal(blocks(`${label}: "8842-1177"`), false, label);
  }
});

test("blocks an expression that is too long to finish checking", () => {
  const padding = "Long help text. ".repeat(80);
  const value = `password: z.string().describe("${padding}").default("${secret}")`;
  assert.equal(blocks(value), true);
});

test("still blocks random secrets in every form", () => {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/!@#$%^&*()=.<>{}";
  for (let round = 0; round < 2_000; round += 1) {
    // The hyphen keeps the value from being a plain identifier, which the scan allows.
    const literal = Array.from({ length: 24 }, (_, index) =>
      index === 12 ? "-" : alphabet[randomInt(alphabet.length)],
    ).join("");
    // "${" and "<...>" are explicit placeholders.
    if (literal.includes("${") || /^<.*>$/.test(literal)) continue;
    for (const value of [
      `DB_PASSWORD=${literal}`,
      `password: "${literal}"`,
      `password=os.getenv("DB_PASSWORD", "${literal}")`,
      `password: z.string().min(8).default("${literal}")`,
    ]) {
      assert.equal(blocks(value), true, value);
    }
  }
});

test("checks code values in linear time", () => {
  const name = "password";
  const size = 512 * 1024;
  for (const [label, unit] of [
    ["closed nested calls", `${`${name}:f(`.repeat(80)}${")".repeat(80)};`],
    ["open nested calls", `${name}:f({`],
    ["open quotes", `${name}:f('`],
    ["schemas", `${name}:z.string() `],
    ["comments", `${name}:f(//`],
    ["blank lines", `${name}:f()\n \n \n`],
    ["chained calls", `${name}:f()\n.a\n`],
    ["references", `${name}::`],
    ["one-time password words", "aotPotp"],
  ] as const) {
    const value = unit.repeat(Math.ceil(size / unit.length));
    const startedAt = performance.now();
    blocks(value);
    assert.ok(performance.now() - startedAt < 3_000, `${label} was scanned too slowly`);
  }
});
