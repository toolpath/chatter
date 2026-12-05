// Finds code in the HEIDENHAIN connector that could write to the control or its PLC (AGENTS.md, Guardrails).
// The LSV2 encoder already refuses each command that is not in READ_ONLY_COMMANDS. This check reads the syntax tree
// of each source file, so a comment or a string cannot hide a call, and a harmless word cannot fail the check:
// - no write-type LSV2 command name,
// - no module that writes files, starts processes or opens other connections,
// - the socket modules and ssh2 only in the files that need them, and only the ssh2 Client methods of a list,
// - a write to a stream only in the one file that sends the telegrams of encodeRequest, and in the fake controls,
// - the wide PLC survey table (plcSurveyReads.ts) in no file of the connector, and no other PLC read table.
// recorderViolations checks the read-only PLC recorder in apps/server/scripts: it may write its own files, but it
// opens no connection and starts no process itself. It reads the control only through openPlcReader.
import ts from 'typescript';

export interface ReadOnlyViolation {
  line: number;
  rule: string;
  text: string;
}

/** The file that opens the LSV2 socket (TCP) and the SSH tunnel */
export const TRANSPORT_FILE = 'lsv2Transport.ts';
/** The file that owns the LSV2 stream: it writes only `socket.write(telegram)`, where telegram = encodeRequest(...) */
export const CONNECTION_FILE = 'lsv2Client.ts';
/** The fake controls of the tests. They answer telegrams, so they write. No source file of Chatter imports them. */
export const TEST_SUPPORT_FILE = 'testSupport.ts';

/** The only files that may make a PLC read table (plcReadTable): PLC_READS, and PLC_SURVEY_READS of the recorder */
export const TABLE_FILES = ['plcReads.ts', 'plcSurveyReads.ts'];

/** The source files that the check reads: not the test files, because the refusal tests must name what is refused */
export function isConnectorSource(file: string): boolean {
  return /\.(ts|js|mts|cts|mjs|cjs)$/.test(file) && !/\.test\.[a-z]+$/.test(file) && !file.endsWith('.d.ts');
}

/** Modules that write files, start processes or open other connections: no file of the connector imports them */
const FORBIDDEN_MODULES = new Set([
  'fs', 'fs/promises', 'child_process', 'worker_threads', 'cluster', 'module', 'dgram', 'tls', 'http', 'https', 'http2',
]);

/** The files that may import a module, and for ssh2 the exports that each file may use */
const LIMITED_MODULES: Record<string, Record<string, readonly string[]>> = {
  net: { [TRANSPORT_FILE]: [], [TEST_SUPPORT_FILE]: [] },
  ssh2: { [TRANSPORT_FILE]: ['Client', 'utils'], [TEST_SUPPORT_FILE]: ['Server', 'utils'] },
};

/**
 * The methods that the transport may call on an ssh2 Client. Each method maps to the methods that the code may call
 * on the object that its callback gets (the second parameter), or to null when the check does not follow that object.
 * The forwardOut channel is the LSV2 stream: CONNECTION_FILE writes only encodeRequest telegrams to it.
 *
 * No exec, shell, subsys or sftp: the tunnel runs no command and moves no file. To read the logbook over SFTP later,
 * add one line here: `sftp: ['stat', 'open', 'read', 'close']`. Then the check lets the code call only these
 * methods on the SFTP session, and `open` only with the flag 'r'.
 */
export const SSH_CLIENT_METHODS: Readonly<Record<string, readonly string[] | null>> = Object.freeze({
  connect: null,
  forwardOut: null,
  on: null,
  end: null,
  destroy: null,
});

/** Stream methods that send bytes. `end()` with no argument only closes. */
const WRITE_METHODS = new Set(['write', 'writev', 'end', 'pipe']);

/** The lines of the file that could write to the control, its PLC or a file. `file` is the name in the folder. */
export function readOnlyViolations(
  file: string,
  text: string,
  sshClientMethods: Readonly<Record<string, readonly string[] | null>> = SSH_CLIENT_METHODS,
): ReadOnlyViolation[] {
  const { source, violations, report } = checker(file, text);
  const name = file.split('/').at(-1)!;

  const ssh2Exports = new Map<string, string>();
  visit(source, node => {
    checkNames(node, name, report);
    checkImport(node, name, report, ssh2Exports);
    checkWrite(node, name, report);
  });
  checkSsh2(source, name, ssh2Exports, sshClientMethods, report);
  return violations.sort((a, b) => a.line - b.line);
}

type Report = (node: ts.Node, rule: string) => void;

/** The syntax tree of the file, and a report that adds a violation with the line of the node */
function checker(file: string, text: string): { source: ts.SourceFile; violations: ReadOnlyViolation[]; report: Report } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const violations: ReadOnlyViolation[] = [];
  const report: Report = (node, rule) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
    violations.push({ line: line + 1, rule, text: text.split('\n')[line].trim() });
  };
  return { source, violations, report };
}

/** A write-type LSV2 command, encodeAnswer outside the fake controls, and plcReadTable outside TABLE_FILES */
function checkNames(node: ts.Node, file: string, report: Report): void {
  // Every LSV2 C_xx command changes the control (send or delete a file, set a parameter, the clock or PLC memory,
  // press a key, lock the keyboard), except C_CC, and the encoder lets C_CC set only the telegram size.
  const isText = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
  if (isText && /\bC_(?!CC\b)[A-Z]{2}\b/.test(node.text)) report(node, 'write-type LSV2 command');
  if (!ts.isIdentifier(node)) return;
  if (/^C_(?!CC$)[A-Z]{2}$/.test(node.text)) report(node, 'write-type LSV2 command');
  if (node.text === 'encodeAnswer' && file !== TEST_SUPPORT_FILE) report(node, 'encodeAnswer outside testSupport.ts');
  if (node.text === 'plcReadTable' && !TABLE_FILES.includes(file)) report(node, `plcReadTable outside ${TABLE_FILES.join(' and ')}`);
}

function visit(node: ts.Node, callback: (node: ts.Node) => void): void {
  callback(node);
  node.forEachChild(child => visit(child, callback));
}

function moduleOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
    return node.arguments[0] ?? node;
  }
  return undefined;
}

/** The module that the node imports (without node:), or undefined. A type import imports nothing. */
function importedModule(node: ts.Node, report: Report): string | undefined {
  const specifier = moduleOf(node);
  if (!specifier) return undefined;
  if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) return undefined;
  if (!ts.isStringLiteralLike(specifier)) {
    report(node, 'import with a computed name');
    return undefined;
  }
  return specifier.text.replace(/^node:/, '');
}

const isModule = (module: string, name: string) => new RegExp(`(^|/)${name}(\\.[a-z]+)?$`).test(module);

function checkImport(node: ts.Node, file: string, report: Report, ssh2Exports: Map<string, string>): void {
  const module = importedModule(node, report);
  if (module === undefined) return;
  const rule = moduleRule(module, file);
  if (rule) return report(node, rule);
  if (module !== 'ssh2') return;
  if (ts.isImportDeclaration(node)) bindingsOf(node, ssh2Exports);
  else report(node, 'ssh2 not through an import');
}

/** Why this file may not import the module, or undefined */
function moduleRule(module: string, file: string): string | undefined {
  if (FORBIDDEN_MODULES.has(module)) return `import of ${module}`;
  const limited = LIMITED_MODULES[module];
  if (limited && !(file in limited)) return `import of ${module} outside ${Object.keys(limited).join(' and ')}`;
  if (isModule(module, 'testSupport') && file !== TEST_SUPPORT_FILE) return 'import of testSupport';
  // The wide survey table is for the PLC recorder only: the connector reads only PLC_READS
  if (isModule(module, 'plcSurveyReads')) return 'import of plcSurveyReads: only the PLC recorder reads it';
  return undefined;
}

/** The local names of an ssh2 import: '*' for the whole module, else the export name */
function bindingsOf(node: ts.ImportDeclaration, ssh2Exports: Map<string, string>): void {
  const clause = node.importClause;
  if (!clause) return;
  if (clause.name) ssh2Exports.set(clause.name.text, '*');
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) ssh2Exports.set(bindings.name.text, '*');
  if (bindings && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      if (!element.isTypeOnly) ssh2Exports.set(element.name.text, (element.propertyName ?? element.name).text);
    }
  }
}

/** The name node of a declaration (a variable, an import, a parameter, a property, a function or a class) */
function declarationName(node: ts.Node): ts.Node | undefined {
  const isDeclaration = ts.isVariableDeclaration(node) || ts.isImportClause(node) || ts.isImportSpecifier(node)
    || ts.isNamespaceImport(node) || ts.isBindingElement(node) || ts.isPropertyAssignment(node) || ts.isParameter(node)
    || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node);
  return isDeclaration ? (node as ts.NamedDeclaration).name : undefined;
}

/** The identifiers of the file with this name, which are not a property name or the name of a declaration */
function usesOf(source: ts.SourceFile, name: string): ts.Identifier[] {
  const uses: ts.Identifier[] = [];
  visit(source, node => {
    if (!ts.isIdentifier(node) || node.text !== name) return;
    const parent = node.parent;
    const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
      || (ts.isBindingElement(parent) && parent.propertyName === node);
    if (!isPropertyName && declarationName(parent) !== node) uses.push(node);
  });
  return uses;
}

function checkSsh2(
  source: ts.SourceFile,
  file: string,
  ssh2Exports: Map<string, string>,
  sshClientMethods: Readonly<Record<string, readonly string[] | null>>,
  report: Report,
): void {
  for (const [local, exported] of [...ssh2Exports]) {
    if (exported === '*') checkWholeModule(source, local, ssh2Exports, report);
  }

  const allowed = LIMITED_MODULES.ssh2[file] ?? [];
  for (const [local, exported] of ssh2Exports) {
    if (exported === '*') continue;
    const first = usesOf(source, local)[0];
    if (!allowed.includes(exported)) report(first ?? source, `ssh2 ${exported} outside the files that may use it`);
    if (exported === 'Client') checkClients(source, local, sshClientMethods, report);
  }
}

/** The whole module is used only as `const { X } = ssh2`: then the check knows each export by its local name */
function checkWholeModule(source: ts.SourceFile, local: string, ssh2Exports: Map<string, string>, report: Report): void {
  for (const use of usesOf(source, local)) {
    const parent = use.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === use) {
      report(use, `ssh2.${parent.name.text}: take it with const { ... } = ssh2`);
    } else if (ts.isVariableDeclaration(parent) && parent.initializer === use && ts.isObjectBindingPattern(parent.name)) {
      parent.name.elements.forEach(element => takeExport(element, ssh2Exports, report));
    } else {
      report(use, 'ssh2 used as a value');
    }
  }
}

function takeExport(element: ts.BindingElement, ssh2Exports: Map<string, string>, report: Report): void {
  const key = element.propertyName ?? element.name;
  if (ts.isIdentifier(key) && ts.isIdentifier(element.name)) ssh2Exports.set(element.name.text, key.text);
  else report(element, 'ssh2 export with a computed name');
}

/** Each Client is `const client = new Client()`, and the code calls only the listed methods on it */
function checkClients(
  source: ts.SourceFile,
  clientClass: string,
  sshClientMethods: Readonly<Record<string, readonly string[] | null>>,
  report: Report,
): void {
  for (const use of usesOf(source, clientClass)) {
    const created = use.parent;
    const declaration = created.parent;
    const isConst = declaration?.parent && ts.isVariableDeclarationList(declaration.parent)
      && (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
    if (!ts.isNewExpression(created) || created.expression !== use || !ts.isVariableDeclaration(declaration)
      || !ts.isIdentifier(declaration.name) || !isConst) {
      report(use, 'SSH client: only const client = new Client()');
      continue;
    }
    checkCalls(source, declaration.name.text, sshClientMethods, 'SSH client', report);
  }
}

/** Each use of the object is a call of a listed method. A method with a list also checks its callback's object. */
function checkCalls(
  source: ts.SourceFile,
  object: string,
  methods: Readonly<Record<string, readonly string[] | null>>,
  what: string,
  report: Report,
): void {
  for (const use of usesOf(source, object)) {
    const access = use.parent;
    const call = access.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== use || !ts.isCallExpression(call) || call.expression !== access) {
      report(use, `${what}: only calls of ${Object.keys(methods).join(', ')}`);
      continue;
    }
    const method = access.name.text;
    if (!Object.hasOwn(methods, method)) {
      report(access, `${what}: ${method}() is not allowed`);
      continue;
    }
    if (what !== 'SSH client' && method === 'open') checkOpenFlag(call, report);
    const inner = methods[method];
    if (inner) checkSession(source, call, inner, what, method, report);
  }
}

/** The object that the callback of the call gets (its second parameter) is used only with the listed methods */
function checkSession(
  source: ts.SourceFile,
  call: ts.CallExpression,
  methods: readonly string[],
  what: string,
  method: string,
  report: Report,
): void {
  const callback = [...call.arguments].reverse().find(argument => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
  const session = callback && (callback as ts.ArrowFunction).parameters[1]?.name;
  if (session && ts.isIdentifier(session)) {
    checkCalls(source, session.text, Object.fromEntries(methods.map(name => [name, null])), `${what} ${method}`, report);
  } else {
    report(call, `${what}: ${method}() needs a callback (error, session)`);
  }
}

/** open(path, 'r'): the flag must be the text 'r' */
function checkOpenFlag(call: ts.CallExpression, report: Report): void {
  const flag = call.arguments[1];
  if (!flag || !ts.isStringLiteralLike(flag) || flag.text !== 'r') report(call, "open() only with the flag 'r'");
}

/** The method of a call that sends bytes to a stream, or undefined */
function streamWrite(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const method = node.expression.name.text;
  if (!WRITE_METHODS.has(method) || (method === 'end' && node.arguments.length === 0)) return undefined;
  return method;
}

function checkWrite(node: ts.Node, file: string, report: Report): void {
  const method = streamWrite(node);
  if (!method || !ts.isCallExpression(node) || file === TEST_SUPPORT_FILE) return;
  if (file === CONNECTION_FILE && method === 'write' && writesEncodedRequest(node) && importsEncodeRequest(node.getSourceFile())) return;
  report(node, `.${method}() to a stream: only socket.write(telegram) of encodeRequest in ${CONNECTION_FILE}`);
}

/**
 * `x.write(telegram)`, where the functions around it declare `telegram` only as `const telegram = encodeRequest(...)`.
 * Another declaration of the same name, also in an inner function, fails the check.
 */
function writesEncodedRequest(call: ts.CallExpression): boolean {
  const [argument, ...rest] = call.arguments;
  if (!argument || rest.length > 0 || !ts.isIdentifier(argument)) return false;
  let outermost: ts.Node | undefined;
  for (let scope: ts.Node | undefined = call.parent; scope && !ts.isSourceFile(scope); scope = scope.parent) {
    if (ts.isFunctionLike(scope)) outermost = scope;
  }
  if (!outermost) return false;
  const declarations: ts.Node[] = [];
  visit(outermost, node => {
    const name = declarationName(node);
    if (name && ts.isIdentifier(name) && name.text === argument.text) declarations.push(node);
  });
  return declarations.length > 0 && declarations.every(isEncodedRequest);
}

/** `const x = encodeRequest(...)` */
function isEncodedRequest(node: ts.Node): boolean {
  if (!ts.isVariableDeclaration(node) || (node.parent.flags & ts.NodeFlags.Const) === 0) return false;
  const value = node.initializer;
  return value !== undefined && ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'encodeRequest';
}

/** encodeRequest is the one of lsv2Protocol.ts: imported from there, under its own name, and declared nowhere else */
function importsEncodeRequest(source: ts.SourceFile): boolean {
  let imported = false;
  let declared = false;
  visit(source, node => {
    const name = declarationName(node);
    if (!name || !ts.isIdentifier(name) || name.text !== 'encodeRequest') return;
    if (ts.isImportSpecifier(node)) {
      const from = node.parent.parent.parent.moduleSpecifier;
      imported ||= !node.propertyName && ts.isStringLiteral(from) && from.text === './lsv2Protocol.js';
    } else {
      declared = true;
    }
  });
  return imported && !declared;
}

/** The modules that open a connection or start a process: the PLC recorder imports none of them */
const RECORDER_FORBIDDEN_MODULES = new Set([...FORBIDDEN_MODULES, 'net', 'ssh2'].filter(module => !module.startsWith('fs')));

/** The scripts of the PLC recorder in apps/server/scripts, and their modules, but not their tests */
export function isRecorderSource(file: string): boolean {
  return /^heidenhain-plc(-[a-z-]+|\/[A-Za-z]+)\.ts$/.test(file) && !/\.test\.ts$/.test(file);
}

/**
 * The lines of a PLC recorder script that could reach the control other than through openPlcReader (whose encoder
 * sends only reads), or write to a stream. It may write its own files (fs). `file` is the path in apps/server/scripts.
 */
export function recorderViolations(file: string, text: string): ReadOnlyViolation[] {
  const { source, violations, report } = checker(file, text);
  visit(source, node => {
    checkNames(node, file, report);
    const module = importedModule(node, report);
    if (module !== undefined && RECORDER_FORBIDDEN_MODULES.has(module)) report(node, `import of ${module} in the PLC recorder`);
    if (module !== undefined && isModule(module, 'testSupport')) report(node, 'import of testSupport');
    if (module !== undefined && isModule(module, 'lsv2Transport')) report(node, 'import of lsv2Transport in the PLC recorder: use openPlcReader');
    const method = streamWrite(node);
    if (method) report(node, `.${method}() to a stream in the PLC recorder`);
  });
  return violations.sort((a, b) => a.line - b.line);
}

/** The commands in "READ_ONLY_COMMANDS = [...]" of lsv2Protocol.ts */
export function readOnlyCommandsIn(text: string): string[] {
  const list = /READ_ONLY_COMMANDS\s*=\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '';
  return [...list.matchAll(/'([^']*)'/g)].map(match => match[1]);
}

/** The values of the object "const LOGIN = { ... }" of lsv2Protocol.ts. A value that is not a plain text gives '?'. */
export function loginNamesIn(text: string): string[] {
  const initializer = initializerOf(text, 'LOGIN');
  let object = initializer;
  while (object && (ts.isAsExpression(object) || ts.isSatisfiesExpression(object) || ts.isParenthesizedExpression(object))) {
    object = object.expression;
  }
  if (!object || !ts.isObjectLiteralExpression(object)) return [];
  return object.properties.map(property =>
    ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer) ? property.initializer.text : '?');
}

/** The text after "=" of the top-level const with this name, or undefined */
export function constantIn(text: string, name: string): string | undefined {
  return initializerOf(text, name)?.getText();
}

function initializerOf(text: string, name: string): ts.Expression | undefined {
  const source = ts.createSourceFile('constants.ts', text, ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations
      .find(item => ts.isIdentifier(item.name) && item.name.text === name);
    if (declaration) return declaration.initializer;
  }
  return undefined;
}
