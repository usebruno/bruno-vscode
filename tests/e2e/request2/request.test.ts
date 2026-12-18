import { runSuites } from '../e2e-helper';

import * as saveDraftOnPrompt from './suites/save-draft-on-prompt';
import * as tags from './suites/tags';

runSuites('request lifecycle', [
  saveDraftOnPrompt,
  tags,
]);
