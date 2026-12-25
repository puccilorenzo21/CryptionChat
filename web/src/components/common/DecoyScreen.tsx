import React, { useState } from 'react';

interface DecoyScreenProps {
  onExit: () => void;
}

/**
 * Benign Calculator decoy screen shown when Stealth / Tab Camouflage is active.
 * Secret exit: enter `1337=` or double-click the calculator title.
 */
/**
 * Safe recursive-descent arithmetic evaluator supporting +, -, *, /, unary +/-, parentheses, and decimals.
 * Replaces `Function()` so strict CSP without `'unsafe-eval'` works cleanly.
 */
export function evaluateSafeArithmetic(input: string): number {
  const cleaned = input.replace(/\s+/g, '');
  if (!cleaned || /[^0-9+\-*/().]/.test(cleaned)) {
    throw new Error('Invalid expression');
  }
  let pos = 0;

  const parseExpression = (): number => {
    let left = parseTerm();
    while (pos < cleaned.length && (cleaned[pos] === '+' || cleaned[pos] === '-')) {
      const op = cleaned[pos++];
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parseFactor();
    while (pos < cleaned.length && (cleaned[pos] === '*' || cleaned[pos] === '/')) {
      const op = cleaned[pos++];
      const right = parseFactor();
      if (op === '/') {
        if (right === 0) return Number.NaN;
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  };

  const parseFactor = (): number => {
    if (cleaned[pos] === '+') {
      pos++;
      return parseFactor();
    }
    if (cleaned[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    if (cleaned[pos] === '(') {
      pos++;
      const val = parseExpression();
      if (cleaned[pos] !== ')') throw new Error('Unmatched parenthesis');
      pos++;
      return val;
    }
    const start = pos;
    let seenDot = false;
    while (pos < cleaned.length) {
      const ch = cleaned[pos];
      if (ch >= '0' && ch <= '9') {
        pos++;
      } else if (ch === '.' && !seenDot) {
        seenDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (pos === start || cleaned.slice(start, pos) === '.') {
      throw new Error('Expected number');
    }
    return Number(cleaned.slice(start, pos));
  };

  const result = parseExpression();
  if (pos !== cleaned.length) {
    throw new Error('Unexpected trailing token');
  }
  return result;
}

export const DecoyScreen: React.FC<DecoyScreenProps> = ({ onExit }) => {
  const [display, setDisplay] = useState('0');
  const [expr, setExpr] = useState('');

  const press = (key: string) => {
    if (key === 'C') {
      setDisplay('0');
      setExpr('');
      return;
    }
    if (key === '=') {
      if (display === '1337' || expr === '1337') {
        onExit();
        return;
      }
      try {
        const result = evaluateSafeArithmetic(expr || display);
        const out = Number.isFinite(result) ? String(result) : 'Error';
        setDisplay(out);
        setExpr(out === 'Error' ? '' : out);
      } catch {
        setDisplay('Error');
        setExpr('');
      }
      return;
    }
    const next = expr === '' && display === '0' && /[0-9]/.test(key) ? key : `${expr}${key}`;
    setExpr(next);
    setDisplay(next);
  };

  const keys = ['C', '(', ')', '/', '7', '8', '9', '*', '4', '5', '6', '-', '1', '2', '3', '+', '0', '.', '='];

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        background: '#F4F5F7',
        color: '#1E293B',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        fontFamily: 'system-ui, sans-serif',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 340,
          background: '#FFFFFF',
          borderRadius: 20,
          padding: 20,
          boxShadow: '0 10px 30px rgba(0,0,0,0.08)',
          border: '1px solid #E2E8F0',
        }}
      >
        <div
          onDoubleClick={onExit}
          style={{ fontSize: 14, fontWeight: 600, color: '#64748B', marginBottom: 12, userSelect: 'none' }}
          title="Calculator"
        >
          Calculator
        </div>
        <div
          style={{
            background: '#F8FAFC',
            borderRadius: 12,
            padding: '16px 14px',
            textAlign: 'right',
            fontSize: 28,
            fontWeight: 600,
            fontFamily: 'monospace',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            marginBottom: 16,
            border: '1px solid #E2E8F0',
          }}
        >
          {display}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
          {keys.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => press(k)}
              style={{
                height: 52,
                borderRadius: 12,
                fontSize: 18,
                fontWeight: 600,
                gridColumn: k === '0' ? 'span 2' : undefined,
                background: k === '=' ? '#2563EB' : ['+', '-', '*', '/'].includes(k) ? '#E2E8F0' : '#F1F5F9',
                color: k === '=' ? '#FFFFFF' : '#0F172A',
              }}
            >
              {k}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
