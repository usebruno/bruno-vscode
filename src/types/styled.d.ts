import 'styled-components';
import type { BrunoTheme } from '../bruno-types/app/theme';

declare module 'styled-components' {
  export interface DefaultTheme extends BrunoTheme {}
}
