/*
 * SLWS Runtime - standalone interpreter for .slws programs.
 * Copyright (c) 2026 SLWS contributors. MIT License.
 * No eval(), Function(), dynamic code generation, or third-party dependencies.
 */

const VERSION = '0.1.0';

export class SLWSError extends Error {
  constructor(message, options = {}) {
    super(String(message));
    this.name = 'SLWSError';
    this.code = options.code || 'SLWS_RUNTIME_ERROR';
    this.retryable = Boolean(options.retryable);
    this.fatal = Boolean(options.fatal);
    this.location = options.location || null;
    this.slwsStack = Array.isArray(options.slwsStack) ? options.slwsStack : [];
    this.partialOutput = Array.isArray(options.partialOutput) ? options.partialOutput : [];
    if (options.cause !== undefined) this.cause = options.cause;
  }

  toJSON() {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      retryable: this.retryable,
      fatal: this.fatal,
      location: this.location,
      slwsStack: this.slwsStack,
      partialOutput: this.partialOutput,
    };
  }
}

class ReturnSignal {
  constructor(value) { this.value = value; }
}

class LoopSignal {
  constructor(kind) { this.kind = kind; }
}

const DEFAULT_CONFIG = Object.freeze({
  AUTO_RECOVERY: true,
  RETRIES: 2,
  ISOLATE_FAILURES: true,
  LOG_ERRORS: true,
  MAX_STEPS: 10000,
  MAX_CALL_DEPTH: 64,
});

const CONFIG_LIMITS = Object.freeze({
  RETRIES: [0, 10],
  MAX_STEPS: [1, 1000000],
  MAX_CALL_DEPTH: [1, 256],
});

function locationOf(token) {
  return token ? { line: token.line, column: token.column } : null;
}

function syntaxError(message, token) {
  const where = token ? ` at line ${token.line}, column ${token.column}` : '';
  return new SLWSError(`${message}${where}`, {
    code: 'SLWS_SYNTAX_ERROR',
    location: locationOf(token),
    fatal: true,
  });
}

class Lexer {
  constructor(source) {
    this.source = String(source).replace(/\r\n?/g, '\n');
    this.index = 0;
    this.line = 1;
    this.column = 1;
    this.tokens = [];
  }

  peek(offset = 0) { return this.source[this.index + offset] ?? ''; }

  advance() {
    const char = this.peek();
    if (char === '') return '';
    this.index += 1;
    if (char === '\n') { this.line += 1; this.column = 1; }
    else this.column += 1;
    return char;
  }

  add(type, value, line, column) {
    this.tokens.push({ type, value, line, column });
  }

  tokenize() {
    while (this.index < this.source.length) {
      const char = this.peek();
      const line = this.line;
      const column = this.column;

      if (char === ' ' || char === '\t' || char === '\f') { this.advance(); continue; }
      if (char === '\n') { this.advance(); this.add('NEWLINE', '\n', line, column); continue; }
      if (char === '#') {
        while (this.peek() && this.peek() !== '\n') this.advance();
        continue;
      }
      if (char === '"' || char === "'") {
        const quote = this.advance();
        let value = '';
        let closed = false;
        while (this.peek()) {
          const current = this.advance();
          if (current === quote) { closed = true; break; }
          if (current === '\n') throw syntaxError('String literals cannot span lines', { line, column });
          if (current === '\\') {
            const escaped = this.advance();
            const escapes = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" };
            value += Object.prototype.hasOwnProperty.call(escapes, escaped) ? escapes[escaped] : escaped;
          } else value += current;
        }
        if (!closed) throw syntaxError('Unterminated string literal', { line, column });
        this.add('STRING', value, line, column);
        continue;
      }
      if (/[0-9]/.test(char)) {
        let raw = '';
        while (/[0-9]/.test(this.peek())) raw += this.advance();
        if (this.peek() === '.' && /[0-9]/.test(this.peek(1))) {
          raw += this.advance();
          while (/[0-9]/.test(this.peek())) raw += this.advance();
        }
        this.add('NUMBER', Number(raw), line, column);
        continue;
      }
      if (/[A-Za-z_]/.test(char)) {
        let value = '';
        while (/[A-Za-z0-9_]/.test(this.peek())) value += this.advance();
        this.add('IDENT', value, line, column);
        continue;
      }
      const two = char + this.peek(1);
      if (['==', '!=', '>=', '<='].includes(two)) {
        this.advance(); this.advance(); this.add('OP', two, line, column); continue;
      }
      if ('+-*/%><=(),{}[]'.includes(char)) {
        this.advance();
        this.add('PUNCT', char, line, column);
        continue;
      }
      throw syntaxError(`Unexpected character '${char}'`, { line, column });
    }
    this.add('EOF', null, this.line, this.column);
    return this.tokens;
  }
}

const PRECEDENCE = {
  OR: 1,
  AND: 2,
  '==': 3, '!=': 3, '>': 4, '<': 4, '>=': 4, '<=': 4,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '%': 6,
};

class Parser {
  constructor(source) {
    this.tokens = new Lexer(source).tokenize();
    this.index = 0;
  }

  current() { return this.tokens[this.index]; }
  previous() { return this.tokens[this.index - 1]; }
  advance() { if (this.current().type !== 'EOF') this.index += 1; return this.previous(); }
  isValue(value) { return this.current().value?.toString().toUpperCase() === value; }
  matchValue(...values) {
    if (values.some((v) => this.isValue(v))) { this.advance(); return true; }
    return false;
  }
  matchType(type) { if (this.current().type === type) { this.advance(); return true; } return false; }
  expectValue(value, message = `Expected '${value}'`) {
    if (this.isValue(value)) return this.advance();
    throw syntaxError(message, this.current());
  }
  expectType(type, message = `Expected ${type.toLowerCase()}`) {
    if (this.current().type === type) return this.advance();
    throw syntaxError(message, this.current());
  }
  expectIdentifier(message = 'Expected an identifier') {
    return this.expectType('IDENT', message);
  }
  skipNewlines() { while (this.matchType('NEWLINE')) {} }
  endStatement() {
    if (this.matchType('NEWLINE')) { this.skipNewlines(); return; }
    if (this.current().type === 'EOF' || this.isValue('END') || this.isValue('ELSE') || this.isValue('RECOVER') || this.current().value === '}') return;
    throw syntaxError('Expected the end of the line', this.current());
  }

  parse() {
    const program = {
      system: 'UnnamedSystem', version: '0.1.0', config: {},
      functions: new Map(), entry: null,
    };
    this.skipNewlines();
    while (this.current().type !== 'EOF') {
      if (this.matchValue('SYSTEM')) {
        const name = this.expectIdentifier('Expected a system name');
        program.system = name.value;
        this.endStatement();
      } else if (this.matchValue('VERSION')) {
        const token = this.current();
        if (!['STRING', 'NUMBER', 'IDENT'].includes(token.type)) throw syntaxError('Expected a version value', token);
        program.version = String(this.advance().value);
        this.endStatement();
      } else if (this.matchValue('CONFIG')) {
        this.parseConfig(program);
      } else if (this.matchValue('FUNCTION')) {
        const fn = this.parseFunction();
        const key = fn.name.toLowerCase();
        if (program.functions.has(key)) throw syntaxError(`Function '${fn.name}' is already defined`, fn.token);
        program.functions.set(key, fn);
      } else if (this.matchValue('START')) {
        const entry = this.expectIdentifier('Expected the entry function name');
        if (program.entry) throw syntaxError('Only one START entry is allowed', entry);
        program.entry = entry.value;
        this.endStatement();
      } else {
        throw syntaxError('Only SYSTEM, VERSION, CONFIG, FUNCTION and START are allowed outside functions', this.current());
      }
      this.skipNewlines();
    }
    if (!program.entry) throw syntaxError('Missing START entry point', this.current());
    if (!program.functions.has(program.entry.toLowerCase())) {
      throw syntaxError(`START refers to undefined function '${program.entry}'`, this.current());
    }
    if (program.functions.get(program.entry.toLowerCase()).params.length !== 0) {
      throw syntaxError('The START function cannot require parameters', this.current());
    }
    this.validateConfig(program.config);
    return program;
  }

  parseConfig(program) {
    this.expectValue('{', "Expected '{' after CONFIG");
    this.skipNewlines();
    while (!this.matchValue('}')) {
      if (this.current().type === 'EOF') throw syntaxError("Missing '}' to close CONFIG", this.current());
      const keyToken = this.expectIdentifier('Expected a configuration key');
      const key = keyToken.value.toUpperCase();
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, key)) {
        throw syntaxError(`Unknown configuration key '${keyToken.value}'`, keyToken);
      }
      if (Object.prototype.hasOwnProperty.call(program.config, key)) {
        throw syntaxError(`Configuration '${key}' is defined more than once`, keyToken);
      }
      const valueToken = this.current();
      if (!['IDENT', 'NUMBER'].includes(valueToken.type)) throw syntaxError(`Expected a value for ${key}`, valueToken);
      this.advance();
      let value = valueToken.value;
      if (valueToken.type === 'IDENT') {
        const normalized = String(value).toUpperCase();
        if (normalized === 'ON' || normalized === 'TRUE') value = true;
        else if (normalized === 'OFF' || normalized === 'FALSE') value = false;
        else throw syntaxError(`Invalid value '${value}' for ${key}`, valueToken);
      }
      program.config[key] = value;
      if (this.current().type === 'NEWLINE') this.skipNewlines();
      else if (!this.isValue('}')) throw syntaxError('Expected a new line or } in CONFIG', this.current());
    }
    this.endStatement();
  }

  validateConfig(config) {
    const merged = { ...DEFAULT_CONFIG, ...config };
    for (const key of ['AUTO_RECOVERY', 'ISOLATE_FAILURES', 'LOG_ERRORS']) {
      if (typeof merged[key] !== 'boolean') throw syntaxError(`${key} must be ON or OFF`, this.current());
    }
    for (const [key, [min, max]] of Object.entries(CONFIG_LIMITS)) {
      const value = merged[key];
      if (!Number.isInteger(value) || value < min || value > max) {
        throw syntaxError(`${key} must be an integer between ${min} and ${max}`, this.current());
      }
    }
  }

  parseFunction() {
    const nameToken = this.expectIdentifier('Expected a function name');
    this.expectValue('(', "Expected '(' after the function name");
    const params = [];
    const seen = new Set();
    if (!this.isValue(')')) {
      do {
        const param = this.expectIdentifier('Expected a parameter name');
        const key = param.value.toLowerCase();
        if (seen.has(key)) throw syntaxError(`Duplicate parameter '${param.value}'`, param);
        seen.add(key); params.push(param.value);
      } while (this.matchValue(','));
    }
    this.expectValue(')', "Expected ')' after parameters");
    this.endStatement();
    const body = this.parseBlock(['END']);
    this.expectValue('END', "Expected END to close FUNCTION");
    this.endStatement();
    return { name: nameToken.value, params, body, token: nameToken };
  }

  parseBlock(stoppers) {
    const body = [];
    this.skipNewlines();
    while (this.current().type !== 'EOF' && !stoppers.some((stop) => this.isValue(stop))) {
      body.push(this.parseStatement());
      this.skipNewlines();
    }
    return body;
  }

  parseStatement() {
    const token = this.current();
    if (this.matchValue('LET') || this.matchValue('SET')) {
      const kind = token.value.toUpperCase();
      const name = this.expectIdentifier('Expected a variable name');
      this.expectValue('=', "Expected '=' after variable name");
      const value = this.parseExpression();
      this.endStatement();
      return { type: kind, name: name.value, value, token };
    }
    if (this.matchValue('PRINT')) {
      const value = this.parseExpression(); this.endStatement();
      return { type: 'PRINT', value, token };
    }
    if (this.matchValue('CALL')) {
      const expression = this.parseCallExpression(token);
      this.endStatement();
      return { type: 'CALL', expression, token };
    }
    if (this.matchValue('RETURN')) {
      const value = (this.current().type === 'NEWLINE' || this.current().type === 'EOF' || this.isValue('END') || this.isValue('ELSE') || this.isValue('RECOVER'))
        ? { type: 'Literal', value: null, token } : this.parseExpression();
      this.endStatement();
      return { type: 'RETURN', value, token };
    }
    if (this.matchValue('RAISE')) {
      const value = this.parseExpression();
      const retryable = this.matchValue('RETRYABLE');
      this.endStatement();
      return { type: 'RAISE', value, retryable, token };
    }
    if (this.matchValue('ASSERT')) {
      const condition = this.parseExpression();
      let message = null;
      if (this.matchValue(',')) message = this.parseExpression();
      this.endStatement();
      return { type: 'ASSERT', condition, message, token };
    }
    if (this.matchValue('TRY')) {
      let retries = null;
      if (this.matchValue('RETRIES')) retries = this.parseExpression();
      this.endStatement();
      const body = this.parseBlock(['RECOVER', 'END']);
      let errorName = null;
      let recovery = [];
      if (this.matchValue('RECOVER')) {
        if (this.matchValue('AS')) errorName = this.expectIdentifier('Expected an error variable name').value;
        this.endStatement();
        recovery = this.parseBlock(['END']);
      }
      this.expectValue('END', "Expected END to close TRY");
      this.endStatement();
      return { type: 'TRY', retries, body, recovery, errorName, token };
    }
    if (this.matchValue('IF')) {
      const condition = this.parseExpression(); this.endStatement();
      const consequent = this.parseBlock(['ELSE', 'END']);
      let alternate = [];
      if (this.matchValue('ELSE')) { this.endStatement(); alternate = this.parseBlock(['END']); }
      this.expectValue('END', "Expected END to close IF");
      this.endStatement();
      return { type: 'IF', condition, consequent, alternate, token };
    }
    if (this.matchValue('WHILE')) {
      const condition = this.parseExpression(); this.endStatement();
      const body = this.parseBlock(['END']);
      this.expectValue('END', "Expected END to close WHILE");
      this.endStatement();
      return { type: 'WHILE', condition, body, token };
    }
    if (this.matchValue('BREAK')) { this.endStatement(); return { type: 'BREAK', token }; }
    if (this.matchValue('CONTINUE')) { this.endStatement(); return { type: 'CONTINUE', token }; }
    throw syntaxError(`Unknown statement '${token.value ?? token.type}'`, token);
  }

  parseCallExpression(token) {
    const name = this.expectIdentifier('Expected a function name after CALL');
    this.expectValue('(', "Expected '(' after function name");
    const args = [];
    if (!this.isValue(')')) {
      do { args.push(this.parseExpression()); } while (this.matchValue(','));
    }
    this.expectValue(')', "Expected ')' after function arguments");
    return { type: 'Call', name: name.value, args, token };
  }

  parseExpression(minPrecedence = 0) {
    let left = this.parseUnary();
    while (true) {
      let operator = this.current().value;
      if (this.current().type === 'IDENT') operator = String(operator).toUpperCase();
      const precedence = PRECEDENCE[operator];
      if (precedence === undefined || precedence < minPrecedence) break;
      const operatorToken = this.advance();
      const right = this.parseExpression(precedence + 1);
      left = { type: 'Binary', operator, left, right, token: operatorToken };
    }
    return left;
  }

  parseUnary() {
    if (this.matchValue('NOT')) return { type: 'Unary', operator: 'NOT', argument: this.parseUnary(), token: this.previous() };
    if (this.matchValue('-')) return { type: 'Unary', operator: '-', argument: this.parseUnary(), token: this.previous() };
    return this.parsePrimary();
  }

  parsePrimary() {
    const token = this.current();
    if (this.matchType('NUMBER') || this.matchType('STRING')) return { type: 'Literal', value: token.value, token };
    if (this.matchValue('TRUE')) return { type: 'Literal', value: true, token };
    if (this.matchValue('FALSE')) return { type: 'Literal', value: false, token };
    if (this.matchValue('NULL')) return { type: 'Literal', value: null, token };
    if (this.matchValue('(')) {
      const expression = this.parseExpression(); this.expectValue(')', "Expected ')' after expression"); return expression;
    }
    if (this.matchValue('[')) {
      const items = [];
      if (!this.isValue(']')) { do { items.push(this.parseExpression()); } while (this.matchValue(',')); }
      this.expectValue(']', "Expected ']' after array values");
      return { type: 'Array', items, token };
    }
    if (this.current().type === 'IDENT') {
      this.advance();
      if (this.matchValue('(')) {
        const args = [];
        if (!this.isValue(')')) { do { args.push(this.parseExpression()); } while (this.matchValue(',')); }
        this.expectValue(')', "Expected ')' after function arguments");
        return { type: 'Call', name: token.value, args, token };
      }
      return { type: 'Variable', name: token.value, token };
    }
    throw syntaxError('Expected an expression', token);
  }
}

function normalizeError(error, location = null, stack = []) {
  if (error instanceof SLWSError) {
    if (!error.location && location) error.location = location;
    if (!error.slwsStack.length && stack.length) error.slwsStack = [...stack];
    return error;
  }
  if (error instanceof ReturnSignal || error instanceof LoopSignal) return error;
  const retryable = Boolean(error && error.retryable === true);
  return new SLWSError(error?.message || String(error), {
    code: error?.code || 'SLWS_HOST_ERROR',
    retryable,
    location,
    slwsStack: stack,
    cause: error,
  });
}

function stringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return '[value]'; }
  }
  return String(value);
}

function isTruthy(value) { return !(value === false || value === null || value === undefined || value === 0 || value === ''); }
function cloneScope(scope) { return new Map(scope); }

const BUILTINS = Object.freeze({
  LEN: (value) => {
    if (typeof value === 'string' || Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    throw new SLWSError('LEN expects a string, array or object', { code: 'SLWS_TYPE_ERROR' });
  },
  UPPER: (value) => stringify(value).toUpperCase(),
  LOWER: (value) => stringify(value).toLowerCase(),
  STRING: (value) => stringify(value),
  NUMBER: (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new SLWSError('NUMBER could not convert the value', { code: 'SLWS_TYPE_ERROR' });
    return number;
  },
  ABS: (value) => Math.abs(Number(value)),
  MIN: (...values) => Math.min(...values.map(Number)),
  MAX: (...values) => Math.max(...values.map(Number)),
  ROUND: (value) => Math.round(Number(value)),
  CONTAINS: (container, item) => {
    if (typeof container === 'string' || Array.isArray(container)) return container.includes(item);
    throw new SLWSError('CONTAINS expects a string or array as its first argument', { code: 'SLWS_TYPE_ERROR' });
  },
  TYPEOF: (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
});

class Interpreter {
  constructor(program, options = {}) {
    this.program = program;
    this.options = options;
    this.config = { ...DEFAULT_CONFIG, ...program.config };
    this.steps = 0;
    this.logs = [];
    this.output = [];
    this.callDepth = 0;
    this.functions = options.functions || {};
    this.functionLookup = new Map();
    for (const [key, fn] of Object.entries(this.functions)) this.functionLookup.set(key.toLowerCase(), fn);
    this.startedAt = Date.now();
  }

  log(level, event, details = {}) {
    if (!this.config.LOG_ERRORS && level === 'error') return;
    const entry = { level, event, timestamp: new Date().toISOString(), ...details };
    this.logs.push(entry);
    try { this.options.onLog?.(entry); } catch { /* Logging must not break the SLWS program. */ }
  }

  checkLimits(token) {
    this.steps += 1;
    if (this.options.signal?.aborted) {
      throw new SLWSError('Execution was cancelled', { code: 'SLWS_ABORTED', fatal: true, location: locationOf(token) });
    }
    if (this.steps > this.config.MAX_STEPS) {
      throw new SLWSError(`Execution step limit (${this.config.MAX_STEPS}) exceeded`, {
        code: 'SLWS_STEP_LIMIT', fatal: true, location: locationOf(token),
      });
    }
  }

  async run() {
    const main = this.program.functions.get(this.program.entry.toLowerCase());
    const context = { scope: new Map(), output: this.output, stack: [], depth: 0, loopDepth: 0 };
    let value = null;
    try {
      value = await this.callUserFunction(main, [], context, main.token);
    } catch (error) {
      const normalized = normalizeError(error, locationOf(main.token), [main.name]);
      normalized.partialOutput = [...this.output];
      for (const line of this.output) {
        try { this.options.onOutput?.(line); } catch { /* Output observers cannot break execution. */ }
      }
      this.log('error', 'execution_failed', { code: normalized.code, message: normalized.message, location: normalized.location });
      throw normalized;
    }
    for (const line of this.output) {
      try { this.options.onOutput?.(line); } catch { /* Output observers cannot break execution. */ }
    }
    return {
      system: this.program.system,
      version: this.program.version,
      output: [...this.output],
      logs: [...this.logs],
      value,
      stats: { steps: this.steps, durationMs: Date.now() - this.startedAt, functions: this.program.functions.size },
    };
  }

  async callUserFunction(fn, args, parentContext, token) {
    if (this.callDepth >= this.config.MAX_CALL_DEPTH) {
      throw new SLWSError(`Maximum call depth (${this.config.MAX_CALL_DEPTH}) exceeded`, {
        code: 'SLWS_CALL_DEPTH', fatal: true, location: locationOf(token), slwsStack: parentContext.stack,
      });
    }
    if (args.length !== fn.params.length) {
      throw new SLWSError(`${fn.name} expects ${fn.params.length} argument(s), received ${args.length}`, {
        code: 'SLWS_ARGUMENT_ERROR', location: locationOf(token), slwsStack: parentContext.stack,
      });
    }
    const scope = new Map();
    fn.params.forEach((param, index) => scope.set(param.toLowerCase(), args[index]));
    const context = {
      scope,
      output: parentContext.output,
      stack: [...parentContext.stack, fn.name],
      depth: parentContext.depth + 1,
      loopDepth: 0,
    };
    this.callDepth += 1;
    try {
      await this.executeBlock(fn.body, context);
      return null;
    } catch (signal) {
      if (signal instanceof ReturnSignal) return signal.value;
      throw normalizeError(signal, locationOf(token), context.stack);
    } finally {
      this.callDepth -= 1;
    }
  }

  async executeBlock(statements, context) {
    for (const statement of statements) {
      this.checkLimits(statement.token);
      await this.executeStatement(statement, context);
    }
  }

  async executeStatement(statement, context) {
    switch (statement.type) {
      case 'LET': {
        const key = statement.name.toLowerCase();
        if (context.scope.has(key)) throw new SLWSError(`Variable '${statement.name}' already exists in this scope; use SET to change it`, { code: 'SLWS_VARIABLE_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
        context.scope.set(key, await this.evaluate(statement.value, context));
        return;
      }
      case 'SET': {
        const key = statement.name.toLowerCase();
        if (!context.scope.has(key)) throw new SLWSError(`Variable '${statement.name}' is not defined in this function`, { code: 'SLWS_VARIABLE_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
        context.scope.set(key, await this.evaluate(statement.value, context));
        return;
      }
      case 'PRINT': context.output.push(stringify(await this.evaluate(statement.value, context))); return;
      case 'CALL': await this.evaluate(statement.expression, context); return;
      case 'RETURN': throw new ReturnSignal(await this.evaluate(statement.value, context));
      case 'RAISE': {
        const message = stringify(await this.evaluate(statement.value, context));
        throw new SLWSError(message, { code: 'SLWS_RAISED_ERROR', retryable: statement.retryable, location: locationOf(statement.token), slwsStack: context.stack });
      }
      case 'ASSERT': {
        const condition = await this.evaluate(statement.condition, context);
        if (!isTruthy(condition)) {
          const message = statement.message ? stringify(await this.evaluate(statement.message, context)) : 'Assertion failed';
          throw new SLWSError(message, { code: 'SLWS_ASSERTION_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
        }
        return;
      }
      case 'IF': {
        const branch = isTruthy(await this.evaluate(statement.condition, context)) ? statement.consequent : statement.alternate;
        await this.executeBlock(branch, context); return;
      }
      case 'WHILE': {
        while (isTruthy(await this.evaluate(statement.condition, context))) {
          this.checkLimits(statement.token);
          const loopContext = { ...context, loopDepth: context.loopDepth + 1 };
          try {
            await this.executeBlock(statement.body, loopContext);
          } catch (signal) {
            if (signal instanceof LoopSignal && signal.kind === 'BREAK') return;
            if (signal instanceof LoopSignal && signal.kind === 'CONTINUE') continue;
            throw signal;
          }
        }
        return;
      }
      case 'BREAK':
        if (context.loopDepth < 1) throw new SLWSError('BREAK can only be used inside WHILE', { code: 'SLWS_CONTROL_FLOW_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
        throw new LoopSignal('BREAK');
      case 'CONTINUE':
        if (context.loopDepth < 1) throw new SLWSError('CONTINUE can only be used inside WHILE', { code: 'SLWS_CONTROL_FLOW_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
        throw new LoopSignal('CONTINUE');
      case 'TRY': await this.executeTry(statement, context); return;
      default: throw new SLWSError(`Unsupported statement '${statement.type}'`, { code: 'SLWS_INTERNAL_ERROR', fatal: true, location: locationOf(statement.token) });
    }
  }

  async executeTry(statement, context) {
    let retries = this.config.RETRIES;
    if (statement.retries) {
      const requested = await this.evaluate(statement.retries, context);
      if (!Number.isInteger(requested) || requested < 0 || requested > 10) {
        throw new SLWSError('TRY RETRIES must be an integer between 0 and 10', { code: 'SLWS_CONFIG_ERROR', location: locationOf(statement.token), slwsStack: context.stack });
      }
      retries = requested;
    }
    let attempt = 0;
    while (true) {
      const isolate = this.config.ISOLATE_FAILURES;
      const trialScope = isolate ? cloneScope(context.scope) : context.scope;
      const trialOutput = isolate ? [] : context.output;
      const trialContext = { ...context, scope: trialScope, output: trialOutput };
      try {
        await this.executeBlock(statement.body, trialContext);
        if (isolate) {
          context.scope.clear();
          for (const [key, value] of trialScope) context.scope.set(key, value);
          context.output.push(...trialOutput);
        }
        return;
      } catch (error) {
        if (error instanceof ReturnSignal || error instanceof LoopSignal) {
          if (isolate) {
            context.scope.clear();
            for (const [key, value] of trialScope) context.scope.set(key, value);
            context.output.push(...trialOutput);
          }
          throw error;
        }
        const normalized = normalizeError(error, locationOf(statement.token), context.stack);
        if (normalized.fatal) throw normalized;
        const canRetry = this.config.AUTO_RECOVERY && normalized.retryable && !normalized.fatal && attempt < retries;
        if (canRetry) {
          attempt += 1;
          this.log('warning', 'retry', { attempt, maxRetries: retries, code: normalized.code, message: normalized.message, stack: context.stack });
          continue;
        }
        this.log('warning', 'recovery_started', { attempts: attempt + 1, code: normalized.code, message: normalized.message, stack: context.stack });
        const errorKey = statement.errorName?.toLowerCase();
        const hadPreviousErrorValue = errorKey ? context.scope.has(errorKey) : false;
        const previousErrorValue = errorKey ? context.scope.get(errorKey) : undefined;
        if (errorKey) context.scope.set(errorKey, normalized.message);
        const restoreErrorBinding = () => {
          if (!errorKey) return;
          if (hadPreviousErrorValue) context.scope.set(errorKey, previousErrorValue);
          else context.scope.delete(errorKey);
        };
        try {
          await this.executeBlock(statement.recovery, context);
          restoreErrorBinding();
          this.log('info', 'recovery_completed', { code: normalized.code, stack: context.stack });
          return;
        } catch (recoveryError) {
          restoreErrorBinding();
          if (recoveryError instanceof ReturnSignal || recoveryError instanceof LoopSignal) throw recoveryError;
          const recovery = normalizeError(recoveryError, locationOf(statement.token), context.stack);
          throw new SLWSError(`Recovery failed: ${recovery.message}`, {
            code: 'SLWS_RECOVERY_FAILED', fatal: recovery.fatal, location: recovery.location,
            slwsStack: context.stack, cause: recovery,
          });
        }
      }
    }
  }

  async evaluate(expression, context) {
    switch (expression.type) {
      case 'Literal': return expression.value;
      case 'Array': {
        const values = [];
        for (const item of expression.items) values.push(await this.evaluate(item, context));
        return values;
      }
      case 'Variable': {
        const key = expression.name.toLowerCase();
        if (!context.scope.has(key)) throw new SLWSError(`Variable '${expression.name}' is not defined`, { code: 'SLWS_VARIABLE_ERROR', location: locationOf(expression.token), slwsStack: context.stack });
        return context.scope.get(key);
      }
      case 'Unary': {
        const value = await this.evaluate(expression.argument, context);
        if (expression.operator === 'NOT') return !isTruthy(value);
        if (typeof value !== 'number') throw new SLWSError('Unary - expects a number', { code: 'SLWS_TYPE_ERROR', location: locationOf(expression.token), slwsStack: context.stack });
        return -value;
      }
      case 'Binary': return this.evaluateBinary(expression, context);
      case 'Call': {
        const args = [];
        for (const item of expression.args) args.push(await this.evaluate(item, context));
        return this.callFunction(expression.name, args, context, expression.token);
      }
      default: throw new SLWSError(`Unsupported expression '${expression.type}'`, { code: 'SLWS_INTERNAL_ERROR', fatal: true, location: locationOf(expression.token) });
    }
  }

  async evaluateBinary(expression, context) {
    const left = await this.evaluate(expression.left, context);
    if (expression.operator === 'AND' && !isTruthy(left)) return false;
    if (expression.operator === 'OR' && isTruthy(left)) return true;
    const right = await this.evaluate(expression.right, context);
    switch (expression.operator) {
      case 'AND': return isTruthy(left) && isTruthy(right);
      case 'OR': return isTruthy(left) || isTruthy(right);
      case '==': return left === right;
      case '!=': return left !== right;
      case '>': return left > right;
      case '<': return left < right;
      case '>=': return left >= right;
      case '<=': return left <= right;
      case '+':
        if (typeof left === 'string' || typeof right === 'string') return stringify(left) + stringify(right);
        if (typeof left !== 'number' || typeof right !== 'number') throw new SLWSError('+ expects two numbers or at least one string', { code: 'SLWS_TYPE_ERROR', location: locationOf(expression.token), slwsStack: context.stack });
        return left + right;
      case '-': case '*': case '/': case '%': {
        if (typeof left !== 'number' || typeof right !== 'number') throw new SLWSError(`${expression.operator} expects numeric values`, { code: 'SLWS_TYPE_ERROR', location: locationOf(expression.token), slwsStack: context.stack });
        if ((expression.operator === '/' || expression.operator === '%') && right === 0) throw new SLWSError('Division by zero', { code: 'SLWS_ARITHMETIC_ERROR', location: locationOf(expression.token), slwsStack: context.stack });
        if (expression.operator === '-') return left - right;
        if (expression.operator === '*') return left * right;
        if (expression.operator === '/') return left / right;
        return left % right;
      }
      default: throw new SLWSError(`Unknown operator '${expression.operator}'`, { code: 'SLWS_INTERNAL_ERROR', fatal: true });
    }
  }

  async callFunction(name, args, context, token) {
    const key = name.toLowerCase();
    const userFunction = this.program.functions.get(key);
    if (userFunction) return this.callUserFunction(userFunction, args, context, token);
    const builtin = BUILTINS[name.toUpperCase()];
    if (builtin) {
      try { return builtin(...args); }
      catch (error) { throw normalizeError(error, locationOf(token), context.stack); }
    }
    const hostFunction = this.functionLookup.get(key);
    if (hostFunction !== undefined) {
      const fn = typeof hostFunction === 'function' ? hostFunction : hostFunction?.fn;
      if (typeof fn !== 'function') throw new SLWSError(`Host function '${name}' is not callable`, { code: 'SLWS_HOST_FUNCTION_ERROR', location: locationOf(token), slwsStack: context.stack });
      try { return await fn(...args); }
      catch (error) {
        const normalized = normalizeError(error, locationOf(token), context.stack);
        if (hostFunction && typeof hostFunction === 'object' && hostFunction.retryable === true && error?.retryable !== false) normalized.retryable = true;
        throw normalized;
      }
    }
    throw new SLWSError(`Unknown function '${name}'`, { code: 'SLWS_FUNCTION_NOT_FOUND', location: locationOf(token), slwsStack: context.stack });
  }
}

function compile(source) {
  const program = new Parser(source).parse();
  return Object.freeze({
    system: program.system,
    version: program.version,
    run: (options = {}) => new Interpreter(program, options).run(),
  });
}

async function runURL(url, options = {}) {
  if (typeof fetch !== 'function') throw new SLWSError('This environment does not provide fetch(); pass source text to SLWS.run instead', { code: 'SLWS_FETCH_UNAVAILABLE' });
  const response = await fetch(url, { signal: options.signal, cache: options.cache || 'default' });
  if (!response.ok) throw new SLWSError(`Could not load ${url}: HTTP ${response.status}`, { code: 'SLWS_LOAD_ERROR' });
  return run(await response.text(), options);
}

async function run(source, options = {}) { return compile(source).run(options); }

export const SLWS = Object.freeze({
  version: VERSION,
  compile,
  run,
  runURL,
  load: async (url, options = {}) => {
    if (typeof fetch !== 'function') throw new SLWSError('This environment does not provide fetch()', { code: 'SLWS_FETCH_UNAVAILABLE' });
    const response = await fetch(url, { signal: options.signal, cache: options.cache || 'default' });
    if (!response.ok) throw new SLWSError(`Could not load ${url}: HTTP ${response.status}`, { code: 'SLWS_LOAD_ERROR' });
    return compile(await response.text());
  },
});

export default SLWS;
