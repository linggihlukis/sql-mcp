import { AppError } from '../errors.js';

/**
 * Builds the read-only statement guard for one SQL dialect.
 *
 * The descriptor is the only place a dialect's lexical rules live; the scanner is shared, so a
 * dialect cannot drift into accepting a write that another rejects.
 */
export function createReadOnlyGuard(syntax) {
  const allowedFirstWords = new Set(syntax.allowedFirstWords);
  const depthZeroBanned = new Set(syntax.depthZeroBanned);
  const withBanned = new Set([...syntax.withBanned, ...syntax.depthZeroBanned]);
  const sequences = syntax.bannedSequences ?? [];
  // A statement that opens a write (`EXPLAIN ANALYZE UPDATE`) must be judged on every word, not
  // only the depth-zero ones, because the write sits inside the plan it describes.
  const firstWordBanned = new Map(Object.entries(syntax.firstWordBanned ?? {}));

  return function assertReadOnly(sqlText) {
    const statements = splitStatements(sqlText, syntax);
    if (statements.length === 0) {
      throw new AppError('SQL query must be a non-empty statement.', { code: 'INVALID_QUERY' });
    }
    if (statements.length > 1) {
      throw new AppError(
        'Read-only connections accept a single read statement per call. Split the SQL into separate execute_sql calls.',
        { code: 'READ_ONLY_VIOLATION' },
      );
    }
    const words = tokenizeWords(statements[0], syntax);
    const first = words.find((entry) => entry.depthZero)?.word;
    if (!first) {
      throw new AppError('SQL query must be a non-empty statement.', { code: 'INVALID_QUERY' });
    }
    if (first === 'WITH') {
      const banned = words.find((entry) => withBanned.has(entry.word));
      if (banned) {
        throw new AppError(`Read-only connections reject statements containing "${banned.word}".`, {
          code: 'READ_ONLY_VIOLATION',
        });
      }
      const sequence = findSequence(words, sequences);
      if (sequence) {
        throw new AppError(`Read-only connections reject statements containing "${sequence}".`, {
          code: 'READ_ONLY_VIOLATION',
        });
      }
      return;
    }
    if (!allowedFirstWords.has(first)) {
      throw new AppError(`Read-only connections reject "${first}" statements.`, {
        code: 'READ_ONLY_VIOLATION',
      });
    }
    const extraBanned = firstWordBanned.get(first);
    if (extraBanned) {
      const banned = words.find((entry) => extraBanned.includes(entry.word));
      if (banned) {
        throw new AppError(`Read-only connections reject statements containing "${banned.word}".`, {
          code: 'READ_ONLY_VIOLATION',
        });
      }
    }
    const banned = words.find((entry) => depthZeroBanned.has(entry.word));
    if (banned) {
      throw new AppError(`Read-only connections reject statements containing "${banned.word}".`, {
        code: 'READ_ONLY_VIOLATION',
      });
    }
    const sequence = findSequence(words, sequences);
    if (sequence) {
      throw new AppError(`Read-only connections reject statements containing "${sequence}".`, {
        code: 'READ_ONLY_VIOLATION',
      });
    }
  };
}

/** The first banned word sequence that appears in order, joined for the error message. */
function findSequence(words, sequences) {
  for (const sequence of sequences) {
    for (let start = 0; start + sequence.length <= words.length; start += 1) {
      if (sequence.every((word, offset) => words[start + offset].word === word)) {
        return sequence.join(' ');
      }
    }
  }
  return null;
}

function stringQuoteAt(syntax, char) {
  return syntax.stringQuotes.find((entry) => entry.quote === char);
}

/**
 * Returns the string quote that starts at `index`, including a dialect prefix such as PostgreSQL's
 * `E'...'` or `U&'...'`. The prefix must start a token; an identifier ending in `E` followed by a
 * quote is not an escape string.
 */
function stringStartAt(text, index, syntax) {
  const previous = index > 0 ? text[index - 1] : '';
  if (!previous || !syntax.wordChars.test(previous)) {
    for (const entry of syntax.escapeStringPrefixes ?? []) {
      const end = index + entry.prefix.length;
      if (text.slice(index, end).toUpperCase() !== entry.prefix.toUpperCase()) continue;
      if (text[end] !== entry.quote) continue;
      return { ...entry, prefixLength: entry.prefix.length };
    }
  }
  const quote = stringQuoteAt(syntax, text[index]);
  return quote ? { ...quote, prefixLength: 0 } : null;
}

/**
 * Skips a PostgreSQL dollar-quoted string such as `$$...$$` or `$tag$...$tag$`. The opening
 * delimiter cannot touch a preceding identifier, because PostgreSQL treats `name$tag$` as one
 * identifier rather than the start of a string.
 */
function dollarQuoteAt(text, index, syntax) {
  if (!syntax.dollarQuotes || text[index] !== '$') return null;
  const previous = index > 0 ? text[index - 1] : '';
  if (previous && syntax.wordChars.test(previous)) return null;
  const match = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(text.slice(index));
  if (!match) return null;
  const delimiter = match[0];
  const close = text.indexOf(delimiter, index + delimiter.length);
  return { end: close === -1 ? text.length : close + delimiter.length };
}

function identifierAt(text, index, syntax) {
  for (const entry of syntax.identifierQuotes) {
    if (!text.startsWith(entry.open, index)) continue;
    let cursor = index + entry.open.length;
    let value = '';
    while (cursor <= text.length) {
      const close = text.indexOf(entry.close, cursor);
      if (close === -1) return { end: text.length, value: value + text.slice(cursor) };
      // A doubled close delimiter is one literal character inside the identifier, so the identifier
      // continues. Treating it as the end would hand the rest of `[a]]--]` back to the scanner as
      // code, where `--` starts a comment and the remainder disappears.
      if (text.startsWith(entry.close, close + entry.close.length)) {
        value += text.slice(cursor, close) + entry.close;
        cursor = close + entry.close.length * 2;
        continue;
      }
      value += text.slice(cursor, close);
      return { end: close + entry.close.length, value };
    }
  }
  return null;
}

function blockCommentAt(text, index, syntax) {
  const { open, close } = syntax.blockComment;
  if (!text.startsWith(open, index)) return null;
  // An executable comment runs its body on the server, so treating it as a comment would hide a
  // write from the scanner.
  if (syntax.executableComment && text.startsWith(syntax.executableComment, index)) return null;
  if (!syntax.blockComment.nested) {
    const end = text.indexOf(close, index + open.length);
    return { end: end === -1 ? text.length : end + close.length };
  }
  let depth = 1;
  let cursor = index + open.length;
  while (cursor < text.length && depth > 0) {
    if (text.startsWith(open, cursor)) {
      depth += 1;
      cursor += open.length;
    } else if (text.startsWith(close, cursor)) {
      depth -= 1;
      cursor += close.length;
    } else {
      cursor += 1;
    }
  }
  return { end: cursor };
}

function lineCommentAt(text, index, syntax) {
  return syntax.lineComments.some((prefix) => {
    if (!text.startsWith(prefix, index)) return false;
    if (!syntax.lineCommentNeedsSpace?.includes(prefix)) return true;
    const next = text[index + prefix.length];
    return next === undefined || /\s/.test(next);
  });
}

/**
 * Splits raw SQL into statements at depth-zero semicolons, dropping comments on the way.
 *
 * Comments are removed before the split so a semicolon inside one cannot look like a statement
 * boundary; a semicolon inside a string literal cannot either, because the literal is copied whole.
 */
function splitStatements(text, syntax) {
  const statements = [];
  let current = '';
  let quote = null;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (quote) {
      current += char;
      if (quote.backslash && char === '\\' && i + 1 < text.length) {
        current += text[i + 1];
        i += 2;
        continue;
      }
      if (char === quote.quote) {
        if (quote.doubled && text[i + 1] === quote.quote) {
          current += quote.quote;
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }
    const dollarQuote = dollarQuoteAt(text, i, syntax);
    if (dollarQuote) {
      current += text.slice(i, dollarQuote.end);
      i = dollarQuote.end;
      continue;
    }
    const stringStart = stringStartAt(text, i, syntax);
    if (stringStart) {
      quote = stringStart;
      const openingLength = stringStart.prefixLength + 1;
      current += text.slice(i, i + openingLength);
      i += openingLength;
      continue;
    }
    // Quoted identifiers are copied whole, before comments are considered: `[a--b]` is a name, not
    // a comment start, and `[a;b]` is a name, not a statement boundary. The server reads them that
    // way, so a scanner that does not would either split one statement into two or drop the tail.
    const identifier = identifierAt(text, i, syntax);
    if (identifier) {
      current += text.slice(i, identifier.end);
      i = identifier.end;
      continue;
    }
    if (lineCommentAt(text, i, syntax)) {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    const block = blockCommentAt(text, i, syntax);
    if (block) {
      // A block comment is whitespace to the server, so replacing it with nothing could join the
      // tokens on either side (FOR/*c*/UPDATE would read as FORUPDATE and slip past the guard).
      current += ' ';
      i = block.end;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (char === ';' && depth === 0) {
      statements.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += char;
    i += 1;
  }
  statements.push(current);
  return statements.map((statement) => statement.trim()).filter((statement) => statement.length > 0);
}

/**
 * Words in one statement, each tagged with whether it appeared outside every parenthesis.
 *
 * Quoted identifiers and string literals are skipped rather than tokenized: a table named `Delete`
 * must not read as the `DELETE` keyword.
 */
function tokenizeWords(statement, syntax) {
  const words = [];
  let current = '';
  let quote = null;
  let depth = 0;
  const flush = () => {
    if (current) {
      words.push({ word: current.toUpperCase(), depthZero: true });
      current = '';
    }
  };
  for (let i = 0; i < statement.length; i += 1) {
    const char = statement[i];
    const dollarQuote = !quote ? dollarQuoteAt(statement, i, syntax) : null;
    if (dollarQuote) {
      i = dollarQuote.end - 1;
      continue;
    }
    if (quote) {
      if (quote.backslash && char === '\\') {
        i += 1;
        continue;
      }
      if (char === quote.quote) {
        if (quote.doubled && statement[i + 1] === quote.quote) {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    const stringStart = stringStartAt(statement, i, syntax);
    if (stringStart) {
      quote = stringStart;
      i += stringStart.prefixLength;
      continue;
    }
    const identifier = identifierAt(statement, i, syntax);
    if (identifier) {
      // `end` is already past the closing delimiter, and the loop increments once more.
      i = identifier.end - 1;
      continue;
    }
    if (char === '(') {
      flush();
      depth += 1;
      continue;
    }
    if (char === ')') {
      flush();
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && syntax.wordChars.test(char) && (current || syntax.wordStart.test(char))) {
      current += char;
      continue;
    }
    if (syntax.wordStart.test(char)) {
      flush();
      let nested = '';
      let j = i;
      while (j < statement.length && syntax.wordChars.test(statement[j])) {
        nested += statement[j];
        j += 1;
      }
      words.push({ word: nested.toUpperCase(), depthZero: false });
      i = j - 1;
      continue;
    }
    flush();
  }
  flush();
  return words;
}

const TABLE_CLAUSE_WORDS = new Set([
  'WHERE', 'ON', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'GROUP', 'ORDER',
  'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'SET', 'VALUES', 'USING', 'WITH', 'LIMIT', 'OFFSET',
  'FOR', 'AS', 'SELECT', 'FROM', 'UPDATE', 'INTO', 'DELETE', 'INSERT', 'BY', 'AND', 'OR',
]);

function readToken(text, index, syntax) {
  const char = text[index];
  const dollarQuote = dollarQuoteAt(text, index, syntax);
  if (dollarQuote) return { token: null, end: dollarQuote.end };
  const stringStart = stringStartAt(text, index, syntax);
  if (stringStart) {
    let cursor = index + stringStart.prefixLength + 1;
    while (cursor < text.length) {
      if (stringStart.backslash && text[cursor] === '\\') {
        cursor += 2;
        continue;
      }
      if (text[cursor] === stringStart.quote) {
        if (stringStart.doubled && text[cursor + 1] === stringStart.quote) {
          cursor += 2;
          continue;
        }
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    return { token: null, end: cursor };
  }
  const identifier = identifierAt(text, index, syntax);
  if (identifier) {
    return {
      token: { kind: 'ident', value: identifier.value ?? text.slice(index, identifier.end) },
      end: identifier.end,
    };
  }
  if (lineCommentAt(text, index, syntax)) {
    let cursor = index;
    while (cursor < text.length && text[cursor] !== '\n') cursor += 1;
    return { token: null, end: cursor };
  }
  const block = blockCommentAt(text, index, syntax);
  if (block) return { token: null, end: block.end };
  if (syntax.wordChars.test(char)) {
    let cursor = index;
    while (cursor < text.length && syntax.wordChars.test(text[cursor])) cursor += 1;
    return { token: { kind: 'word', value: text.slice(index, cursor) }, end: cursor };
  }
  if (char === '.' || char === ',' || char === '(' || char === ')' || char === ';') {
    return { token: { kind: 'punct', value: char }, end: index + 1 };
  }
  return { token: null, end: index + 1 };
}

function tokenizeSql(sqlText, syntax) {
  const tokens = [];
  let index = 0;
  while (index < sqlText.length) {
    if (/\s/.test(sqlText[index])) {
      index += 1;
      continue;
    }
    const { token, end } = readToken(sqlText, index, syntax);
    if (token) tokens.push(token);
    index = end;
  }
  return tokens;
}

function isKeyword(token, word) {
  return token?.kind === 'word' && token.value.toUpperCase() === word;
}

function isName(token) {
  return token?.kind === 'word' || token?.kind === 'ident';
}

function isAliasStop(token) {
  return token?.kind === 'word' && TABLE_CLAUSE_WORDS.has(token.value.toUpperCase());
}

function parseTableRef(tokens, start) {
  if (!isName(tokens[start])) return null;
  const parts = [tokens[start].value];
  let index = start + 1;
  while (
    tokens[index]?.kind === 'punct'
    && tokens[index].value === '.'
    && isName(tokens[index + 1])
  ) {
    parts.push(tokens[index + 1].value);
    index += 2;
  }
  return {
    ref: {
      schema: parts.length >= 2 ? parts[parts.length - 2] : null,
      table: parts[parts.length - 1],
    },
    next: index,
  };
}

/**
 * Table references after FROM, JOIN, UPDATE, and INTO, skipping comments and strings.
 *
 * The dialect's syntax descriptor decides what a comment, string, or quoted identifier is. Quoted
 * identifiers keep their inner value, so `[dbo].[Users]` and `` `eosys`.`departments` `` resolve
 * the same way as their unquoted forms. Subqueries after `FROM (` produce no reference of their
 * own; their inner FROM is still scanned on its own.
 */
export function extractTableReferences(sqlText, syntax) {
  if (typeof sqlText !== 'string') return [];
  const tokens = tokenizeSql(sqlText, syntax);
  const refs = [];
  const seen = new Set();
  const add = (ref) => {
    const key = `${(ref.schema ?? '').toLowerCase()}.${ref.table.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  const skipAlias = (cursor) => {
    if (isKeyword(tokens[cursor], 'AS') && isName(tokens[cursor + 1])) return cursor + 2;
    if (isName(tokens[cursor]) && !isAliasStop(tokens[cursor])) return cursor + 1;
    return cursor;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'word') continue;
    const word = token.value.toUpperCase();
    if (word !== 'FROM' && word !== 'JOIN' && word !== 'UPDATE' && word !== 'INTO') continue;
    let cursor = i + 1;
    if (word === 'FROM') {
      while (cursor < tokens.length) {
        const parsed = parseTableRef(tokens, cursor);
        if (!parsed) break;
        add(parsed.ref);
        cursor = skipAlias(parsed.next);
        if (tokens[cursor]?.kind === 'punct' && tokens[cursor].value === ',') {
          cursor += 1;
          continue;
        }
        break;
      }
      i = Math.max(i, cursor - 1);
      continue;
    }
    const parsed = parseTableRef(tokens, cursor);
    if (!parsed) continue;
    add(parsed.ref);
    cursor = skipAlias(parsed.next);
    i = Math.max(i, cursor - 1);
  }
  return refs;
}

/** Splits a dotted object name such as `dbo.Users` or `eosys.departments` into schema and table. */
export function splitQualifiedName(name) {
  const parts = String(name)
    .split('.')
    .map((part) => part.replace(/^[\[\]`"]+|[\[\]`"]+$/g, '').trim())
    .filter(Boolean);
  if (parts.length === 0) return { schema: null, table: String(name) };
  return {
    schema: parts.length >= 2 ? parts[parts.length - 2] : null,
    table: parts[parts.length - 1],
  };
}
