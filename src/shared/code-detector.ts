const LANGUAGE_DEFINITIONS = [
    {
      name: 'javascript',
      patterns: [/const\s+\w+\s*=/, /let\s+\w+\s*=/, /function\s+\w+\s*\(/, /=>/, /console\.log\(/, /import\s+.*\s+from/],
    },
    {
      name: 'typescript',
      patterns: [/interface\s+\w+/, /type\s+\w+\s*=/, /:\s*(string|number|boolean|any|void)/, /as\s+\w+/, /readonly\s+/],
    },
    {
      name: 'python',
      patterns: [/def\s+\w+\s*\(.*\):/, /import\s+\w+/, /from\s+\w+\s+import/, /print\(.*\)/, /if\s+__name__\s*==\s*['"]__main__['"]:/, /class\s+\w+:/],
    },
    {
      name: 'go',
      patterns: [/func\s+\w+\s*\(.*\)/, /package\s+\w+/, /import\s+\(.*\)/, /chan\s+\w+/, /go\s+func/],
    },
    {
      name: 'rust',
      patterns: [/fn\s+\w+\s*\(.*\)/, /let\s+mut\s+/, /match\s+\w+\s*{/, /pub\s+struct/, /use\s+std::/],
    },
    {
      name: 'java',
      patterns: [/public\s+class\s+\w+/, /System\.out\.println/, /public\s+static\s+void\s+main/, /@Override/],
    },
    {
      name: 'c/c++',
      patterns: [/#include\s+<.*>/, /int\s+main\s*\(.*\)/, /std::cout/, /using\s+namespace\s+std;/],
    },
    {
      name: 'sql',
      patterns: [/SELECT\s+.*\s+FROM/i, /INSERT\s+INTO/i, /UPDATE\s+.*\s+SET/i, /DELETE\s+FROM/i, /CREATE\s+TABLE/i, /JOIN\s+\w+\s+ON/i],
    },
    {
      name: 'json',
      patterns: [/^\s*{\s*"\w+"\s*:/, /^\s*\[\s*{\s*"\w+"\s*:/],
    },
] as const;

/** Languages the detector can assign; also the manual override choices. */
export const CODE_LANGUAGES: readonly string[] = [
  ...LANGUAGE_DEFINITIONS.map((definition) => definition.name),
  'text',
];

export function detectLanguage(content: string): string {
  const snippet = content.slice(0, 2000);
  let bestLanguage = 'text';
  let maxScore = 0;

  const codeMarkers = (snippet.match(/[{};]/g) || []).length;
  const lineCount = (snippet.match(/\n/g) || []).length;

  if (snippet.length < 10 && codeMarkers === 0) return 'text';

  for (const lang of LANGUAGE_DEFINITIONS) {
    let score = 0;
    for (const pattern of lang.patterns) {
      if (pattern.test(snippet)) {
        score += 1;
      }
    }

    if (score > maxScore) {
      maxScore = score;
      bestLanguage = lang.name;
    }
  }

  if (maxScore === 0 && codeMarkers < 2 && lineCount < 2) {
    return 'text';
  }

  return bestLanguage;
}
