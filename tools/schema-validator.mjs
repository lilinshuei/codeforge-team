import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'object') return isObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return Number.isInteger(value);
  return false;
}

function resolvePointer(root, pointer) {
  if (pointer === '#') return root;
  if (typeof pointer !== 'string' || !pointer.startsWith('#/')) {
    throw new Error(`unsupported schema reference: ${String(pointer)}`);
  }
  return pointer.slice(2).split('/').reduce((value, token) => {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    return value?.[key];
  }, root);
}

function sameJson(left, right) {
  return isDeepStrictEqual(left, right);
}

function validateNode(value, schema, root, location, errors, depth) {
  if (depth > 64) {
    errors.push(`${location}: schema nesting limit exceeded`);
    return;
  }
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${location}: value is not allowed`);
    return;
  }
  if (!isObject(schema)) {
    errors.push(`${location}: invalid schema node`);
    return;
  }
  if (schema.$ref) {
    validateNode(value, resolvePointer(root, schema.$ref), root, location, errors, depth + 1);
    return;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${location}: expected ${types.join('|')}`);
      return;
    }
  }
  if (Object.hasOwn(schema, 'const') && !sameJson(value, schema.const)) {
    errors.push(`${location}: const mismatch`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => sameJson(value, item))) {
    errors.push(`${location}: enum mismatch`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const item of schema.allOf) validateNode(value, item, root, location, errors, depth + 1);
  }
  if (Array.isArray(schema.anyOf)) {
    const alternatives = schema.anyOf.map((item) => {
      const candidateErrors = [];
      validateNode(value, item, root, location, candidateErrors, depth + 1);
      return candidateErrors;
    });
    if (alternatives.every((candidateErrors) => candidateErrors.length > 0)) {
      errors.push(`${location}: no anyOf alternative matched`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((item) => {
      const candidateErrors = [];
      validateNode(value, item, root, location, candidateErrors, depth + 1);
      return candidateErrors.length === 0;
    }).length;
    if (matches !== 1) errors.push(`${location}: expected exactly one oneOf alternative, matched ${matches}`);
  }
  if (schema.if) {
    const conditionErrors = [];
    validateNode(value, schema.if, root, location, conditionErrors, depth + 1);
    const branch = conditionErrors.length === 0 ? schema.then : schema.else;
    if (branch) validateNode(value, branch, root, location, errors, depth + 1);
  }

  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errors.push(`${location}: too short`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${location}: too long`);
    if (schema.pattern) {
      let pattern;
      try {
        pattern = new RegExp(schema.pattern);
      } catch (error) {
        errors.push(`${location}: invalid schema pattern (${error.message})`);
      }
      if (pattern && !pattern.test(value)) errors.push(`${location}: pattern mismatch`);
    }
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${location}: invalid date-time`);
    if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) errors.push(`${location}: invalid date`);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${location}: below minimum`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${location}: above maximum`);
    if (schema.exclusiveMinimum != null && value <= schema.exclusiveMinimum) errors.push(`${location}: below exclusive minimum`);
    if (schema.exclusiveMaximum != null && value >= schema.exclusiveMaximum) errors.push(`${location}: above exclusive maximum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${location}: too few items`);
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${location}: too many items`);
    if (schema.uniqueItems && value.some((item, index) => value.slice(0, index).some((previous) => sameJson(previous, item)))) {
      errors.push(`${location}: duplicate items`);
    }
    if (schema.items) {
      value.forEach((item, index) => validateNode(item, schema.items, root, `${location}[${index}]`, errors, depth + 1));
    }
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${location}: missing ${key}`);
    }
    const properties = schema.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      if (properties[key]) validateNode(item, properties[key], root, `${location}.${key}`, errors, depth + 1);
      else if (schema.additionalProperties === false) errors.push(`${location}: unexpected ${key}`);
      else if (isObject(schema.additionalProperties)) {
        validateNode(item, schema.additionalProperties, root, `${location}.${key}`, errors, depth + 1);
      }
    }
  }
}

export function validateJsonSchema(value, schema) {
  const errors = [];
  validateNode(value, schema, schema, '$', errors, 0);
  return { ok: errors.length === 0, errors };
}

export function loadJsonSchema(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
