const fs = require('node:fs');
const path = require('node:path');
const {
  buildSchema, getNamedType, graphql, isEnumType, isInputObjectType, isListType,
  isNonNullType, isScalarType, parse, print, separateOperations, typeFromAST, validate,
} = require('graphql');
const { addMocksToSchema } = require('@graphql-tools/mock');

function operationFiles(directory) {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error(`GraphQL directory not found: ${directory}`);
  }
  const files = [];
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.graphql')) files.push(file);
    }
  }
  visit(directory);
  if (!files.length) throw new Error(`No GraphQL operations found in: ${directory}`);
  return files.sort();
}

function inputValue(type, depth = 0) {
  if (depth > 8) throw new Error(`Recursive required GraphQL input: ${type}`);
  if (isNonNullType(type)) return inputValue(type.ofType, depth);
  if (isListType(type)) return [inputValue(type.ofType, depth + 1)];
  if (isEnumType(type)) return type.getValues()[0].value;
  if (isInputObjectType(type)) return Object.fromEntries(Object.values(type.getFields())
    .filter(field => isNonNullType(field.type) && field.defaultValue === undefined)
    .map(field => [field.name, inputValue(field.type, depth + 1)]));
  if (type.name === 'Boolean') return true;
  if (type.name === 'Int' || type.name === 'Float') return 1;
  return 'contract-value';
}

async function makeGraphqlCases(directory, schemaFile) {
  const schema = buildSchema(fs.readFileSync(schemaFile, 'utf8'));
  const mocks = { String: () => 'contract-value', ID: () => 'contract-id',
    Int: () => 1, Float: () => 1, Boolean: () => true };
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__')) continue;
    if (isEnumType(type)) mocks[type.name] = () => type.getValues()[0].value;
    if (isScalarType(type) && !Object.hasOwn(mocks, type.name)) mocks[type.name] = () => 'contract-value';
  }
  const mockSchema = addMocksToSchema({ schema, mocks });
  const cases = [];
  for (const file of operationFiles(directory)) {
    const document = parse(fs.readFileSync(file, 'utf8'));
    const errors = validate(schema, document);
    if (errors.length) throw new Error(`${file}: ${errors.map(error => error.message).join('; ')}`);
    const separated = separateOperations(document);
    for (const operation of document.definitions.filter(node => node.kind === 'OperationDefinition')) {
      if (!operation.name) throw new Error(`Unnamed GraphQL operation: ${file}`);
      const name = operation.name.value;
      if (cases.some(testCase => testCase.operationId === name)) {
        throw new Error(`Duplicate GraphQL operation name: ${name}`);
      }
      const rootFields = operation.selectionSet.selections.filter(selection => selection.kind === 'Field');
      if (rootFields.length !== 1 || operation.selectionSet.selections.length !== 1) {
        throw new Error(`Expected one root field for typed GraphQL operation: ${name}`);
      }
      const variables = Object.fromEntries((operation.variableDefinitions || [])
        .filter(definition => definition.type.kind === 'NonNullType')
        .map(definition => [definition.variable.name.value,
          inputValue(typeFromAST(schema, definition.type))]));
      const query = print(separated[name]);
      const response = await graphql({ schema: mockSchema, source: query,
        operationName: name, variableValues: variables });
      if (response.errors?.length) {
        throw new Error(`${file}: ${response.errors.map(error => error.message).join('; ')}`);
      }
      for (const invocation of ['typed', 'raw']) {
        cases.push({ id: `graphql:${name}:${invocation}`, operationId: name, invocation,
          variableNames: (operation.variableDefinitions || []).map(definition => definition.variable.name.value),
          rootField: rootFields[0].alias?.value || rootFields[0].name.value,
          method: 'POST', path: '/graphql', parameters: [], body: { query, variables }, hasRequestBody: true,
          status: 200, response: { data: JSON.parse(JSON.stringify(response.data)) },
          responseUnspecified: false, responseHeaders: {} });
      }
    }
  }
  return cases;
}

module.exports = { makeGraphqlCases };