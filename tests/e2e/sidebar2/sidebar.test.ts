import { runSuites } from '../e2e-helper';

import * as activeRequestReveal from './suites/active-request-reveal';

runSuites('sidebar lifecycle', [
  activeRequestReveal,
]);
