import 'react-redux';
import type { RootState } from '../webview/providers/ReduxStore/index';

declare module 'react-redux' {
  interface DefaultRootState extends RootState {}
}
