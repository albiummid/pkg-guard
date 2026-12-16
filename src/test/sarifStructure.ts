// A structural check of a SARIF 2.1.0 log: the required fields, the enumerated values, the value types and the allowed keys of the
// objects this writer produces, as the official schema (sarif-schema-2.1.0.json) states them. It is not the full JSON Schema
// validation: it covers the parts of the schema that src/cli/sarif.ts can emit. Returns the problems found (empty when none).

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number): boolean => Number.isInteger(v) && (v as number) >= min;

/** Keys the schema defines for each object type (additionalProperties is false for these). */
const KEYS: Record<string, string[]> = {
  log: ['$schema', 'version', 'runs', 'inlineExternalProperties', 'properties'],
  run: ['tool', 'invocations', 'conversion', 'language', 'versionControlProvenance', 'originalUriBaseIds', 'artifacts', 'logicalLocations',
    'graphs', 'results', 'automationDetails', 'runAggregates', 'baselineGuid', 'redactionTokens', 'defaultEncoding', 'defaultSourceLanguage',
    'newlineSequences', 'columnKind', 'externalPropertyFileReferences', 'threadFlowLocations', 'taxonomies', 'addresses', 'translations',
    'policies', 'webRequests', 'webResponses', 'specialLocations', 'properties'],
  tool: ['driver', 'extensions', 'properties'],
  toolComponent: ['guid', 'name', 'organization', 'product', 'productSuite', 'shortDescription', 'fullDescription', 'fullName', 'version',
    'semanticVersion', 'dottedQuadFileVersion', 'releaseDateUtc', 'downloadUri', 'informationUri', 'globalMessageStrings', 'notifications',
    'rules', 'taxa', 'locations', 'language', 'contents', 'isComprehensive', 'localizedDataSemanticVersion',
    'minimumRequiredLocalizedDataSemanticVersion', 'associatedComponent', 'translationMetadata', 'supportedTaxonomies', 'properties'],
  reportingDescriptor: ['id', 'deprecatedIds', 'guid', 'deprecatedGuids', 'name', 'deprecatedNames', 'shortDescription', 'fullDescription',
    'messageStrings', 'defaultConfiguration', 'helpUri', 'help', 'relationships', 'properties'],
  multiformatMessageString: ['text', 'markdown', 'properties'],
  invocation: ['commandLine', 'arguments', 'responseFiles', 'startTimeUtc', 'endTimeUtc', 'exitCode', 'ruleConfigurationOverrides',
    'notificationConfigurationOverrides', 'toolExecutionNotifications', 'toolConfigurationNotifications', 'exitCodeDescription',
    'exitSignalName', 'exitSignalNumber', 'processStartFailureMessage', 'executionSuccessful', 'machine', 'account', 'processId',
    'executableLocation', 'workingDirectory', 'environmentVariables', 'stdin', 'stdout', 'stderr', 'stdoutStderr', 'properties'],
  notification: ['locations', 'message', 'level', 'threadId', 'timeUtc', 'exception', 'descriptor', 'associatedRule', 'properties'],
  result: ['ruleId', 'ruleIndex', 'rule', 'kind', 'level', 'message', 'analysisTarget', 'locations', 'guid', 'correlationGuid',
    'occurrenceCount', 'partialFingerprints', 'fingerprints', 'stacks', 'codeFlows', 'graphs', 'graphTraversals', 'relatedLocations',
    'suppressions', 'baselineState', 'rank', 'attachments', 'hostedViewerUri', 'workItemUris', 'provenance', 'fixes', 'taxa',
    'webRequest', 'webResponse', 'properties'],
  message: ['text', 'markdown', 'id', 'arguments', 'properties'],
  location: ['id', 'physicalLocation', 'logicalLocations', 'message', 'annotations', 'relationships', 'properties'],
  physicalLocation: ['address', 'artifactLocation', 'region', 'contextRegion', 'properties'],
  artifactLocation: ['uri', 'uriBaseId', 'index', 'description', 'properties'],
  region: ['startLine', 'startColumn', 'endLine', 'endColumn', 'charOffset', 'charLength', 'byteOffset', 'byteLength', 'snippet', 'message',
    'sourceLanguage', 'properties'],
};

const LEVELS = ['none', 'note', 'warning', 'error'];

/** Problems with one object: unknown keys, and the required keys (`required`) missing. */
function checkKeys(where: string, value: Obj, type: string, required: string[], problems: string[]): void {
  for (const key of Object.keys(value)) {
    if (!KEYS[type].includes(key)) problems.push(`${where}: unknown key "${key}" for ${type}`);
  }
  for (const key of required) if (!(key in value)) problems.push(`${where}: missing required "${key}"`);
}

function checkMessage(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where}: message must be an object`);
  checkKeys(where, value, 'message', [], problems);
  if (typeof value.text !== 'string' && typeof value.id !== 'string') problems.push(`${where}: message needs "text" or "id"`);
}

function checkMultiformat(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where}: must be an object`);
  checkKeys(where, value, 'multiformatMessageString', ['text'], problems);
  if (typeof value.text !== 'string') problems.push(`${where}: "text" must be a string`);
}

function checkRegion(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where}: must be an object`);
  checkKeys(where, value, 'region', [], problems);
  if (!('startLine' in value) && !('charOffset' in value) && !('byteOffset' in value)) problems.push(`${where}: needs startLine, charOffset or byteOffset`);
  for (const key of ['startLine', 'startColumn', 'endLine', 'endColumn']) {
    if (key in value && !isInt(value[key], 1)) problems.push(`${where}.${key} must be an integer >= 1`);
  }
}

function checkLocation(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where}: must be an object`);
  checkKeys(where, value, 'location', [], problems);
  const physical = value.physicalLocation;
  if (physical === undefined) return;
  if (!isObj(physical)) return void problems.push(`${where}.physicalLocation must be an object`);
  checkKeys(`${where}.physicalLocation`, physical, 'physicalLocation', [], problems);
  if (!('artifactLocation' in physical) && !('address' in physical)) problems.push(`${where}.physicalLocation needs artifactLocation or address`);
  if (isObj(physical.artifactLocation)) {
    checkKeys(`${where}.artifactLocation`, physical.artifactLocation, 'artifactLocation', [], problems);
    if (typeof physical.artifactLocation.uri !== 'string') problems.push(`${where}.artifactLocation.uri must be a string`);
  } else if ('artifactLocation' in physical) problems.push(`${where}.artifactLocation must be an object`);
  if ('region' in physical) checkRegion(`${where}.region`, physical.region, problems);
}

function checkDescriptor(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where}: must be an object`);
  checkKeys(where, value, 'reportingDescriptor', ['id'], problems);
  if (typeof value.id !== 'string') problems.push(`${where}.id must be a string`);
  if ('shortDescription' in value) checkMultiformat(`${where}.shortDescription`, value.shortDescription, problems);
  if ('help' in value) checkMultiformat(`${where}.help`, value.help, problems);
  if ('helpUri' in value && typeof value.helpUri !== 'string') problems.push(`${where}.helpUri must be a string`);
}

function checkStringMap(where: string, value: unknown, problems: string[]): void {
  if (!isObj(value)) return void problems.push(`${where} must be an object`);
  for (const [key, v] of Object.entries(value)) if (typeof v !== 'string') problems.push(`${where}.${key} must be a string`);
}

/** Every problem found in a SARIF 2.1.0 log, as a path and a reason. An empty array means the structure is valid. */
export function sarifProblems(log: unknown): string[] {
  const problems: string[] = [];
  if (!isObj(log)) return ['log: must be an object'];
  checkKeys('log', log, 'log', ['version', 'runs'], problems);
  if (log.version !== '2.1.0') problems.push('log.version must be "2.1.0"');
  if (!Array.isArray(log.runs)) return [...problems, 'log.runs must be an array'];
  log.runs.forEach((run: unknown, r) => {
    const w = `runs[${r}]`;
    if (!isObj(run)) return void problems.push(`${w}: must be an object`);
    checkKeys(w, run, 'run', ['tool'], problems);
    if (run.columnKind !== undefined && !['utf16CodeUnits', 'unicodeCodePoints'].includes(run.columnKind as string)) {
      problems.push(`${w}.columnKind is not a known value`);
    }
    const tool = run.tool;
    if (!isObj(tool) || !isObj(tool.driver)) return void problems.push(`${w}.tool.driver is required`);
    checkKeys(`${w}.tool`, tool, 'tool', ['driver'], problems);
    const driver = tool.driver;
    checkKeys(`${w}.tool.driver`, driver, 'toolComponent', ['name'], problems);
    if (typeof driver.name !== 'string') problems.push(`${w}.tool.driver.name must be a string`);
    const ruleIds = new Set<string>();
    if (driver.rules !== undefined) {
      (driver.rules as unknown[]).forEach((rule, i) => {
        checkDescriptor(`${w}.tool.driver.rules[${i}]`, rule, problems);
        if (isObj(rule) && typeof rule.id === 'string') ruleIds.add(rule.id);
      });
    }
    for (const [i, inv] of ((run.invocations ?? []) as unknown[]).entries()) {
      const iw = `${w}.invocations[${i}]`;
      if (!isObj(inv)) return void problems.push(`${iw}: must be an object`);
      checkKeys(iw, inv, 'invocation', ['executionSuccessful'], problems);
      if (typeof inv.executionSuccessful !== 'boolean') problems.push(`${iw}.executionSuccessful must be a boolean`);
      for (const [n, note] of ((inv.toolExecutionNotifications ?? []) as unknown[]).entries()) {
        const nw = `${iw}.toolExecutionNotifications[${n}]`;
        if (!isObj(note)) return void problems.push(`${nw}: must be an object`);
        checkKeys(nw, note, 'notification', ['message'], problems);
        checkMessage(`${nw}.message`, note.message, problems);
        if (note.level !== undefined && !LEVELS.includes(note.level as string)) problems.push(`${nw}.level is not a known level`);
      }
    }
    ((run.results ?? []) as unknown[]).forEach((res, i) => {
      const rw = `${w}.results[${i}]`;
      if (!isObj(res)) return void problems.push(`${rw}: must be an object`);
      checkKeys(rw, res, 'result', ['message'], problems);
      checkMessage(`${rw}.message`, res.message, problems);
      if (res.level !== undefined && !LEVELS.includes(res.level as string)) problems.push(`${rw}.level "${String(res.level)}" is not a known level`);
      if (res.ruleId !== undefined) {
        if (typeof res.ruleId !== 'string') problems.push(`${rw}.ruleId must be a string`);
        else if (!ruleIds.has(res.ruleId)) problems.push(`${rw}.ruleId "${res.ruleId}" is not a rule of the driver`);
      }
      if (res.partialFingerprints !== undefined) checkStringMap(`${rw}.partialFingerprints`, res.partialFingerprints, problems);
      for (const [l, loc] of ((res.locations ?? []) as unknown[]).entries()) checkLocation(`${rw}.locations[${l}]`, loc, problems);
    });
  });
  return problems;
}
