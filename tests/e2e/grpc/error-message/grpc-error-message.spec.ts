import * as fs from 'fs';
import * as path from 'path';
import { test, expect } from '../../utils/fixtures';
import {
  openBrunoSidebar,
  createCollection,
  createRequestByType,
  openGrpcRequest,
  loadGrpcProtoFile,
  selectGrpcMethod
} from '../../utils/page/actions';
import { buildCommonLocators } from '../../utils/page/locators';

// No port goes above 65535, so the client throws before it opens a connection.
const INVALID_URL = 'grpc://localhost:99999';

test.describe('gRPC error message', () => {
  test('a call and a reflection that cannot start say why', async ({ page, tmpDir }) => {
    const collectionName = 'gRPC Error Message';
    const requestName = 'InvalidPort';
    const sidebar = await openBrunoSidebar(page);
    await createCollection(sidebar, collectionName, tmpDir);
    await createRequestByType(sidebar, collectionName, { name: requestName, url: INVALID_URL, type: 'gRPC' });

    const editor = await openGrpcRequest(page, sidebar, collectionName, requestName);
    const { grpc, toast } = buildCommonLocators(editor);

    await test.step('Verify a failed reflection names its reason', async () => {
      await grpc.refreshMethodsIcon().click();
      await expect(toast('Failed to load gRPC methods: Invalid URL').first()).toBeVisible();
    });

    await test.step('Verify a failed call names its reason in the response pane', async () => {
      const protoPath = path.join(tmpDir, 'echo.proto');
      fs.copyFileSync(path.resolve(__dirname, '../../utils/fixtures/echo.proto'), protoPath);
      await loadGrpcProtoFile(editor, protoPath);
      await selectGrpcMethod(editor, 'Echo');

      await grpc.sendRequestButton().click();
      await expect(grpc.errorMessage()).toHaveText('Invalid URL');
    });
  });
});
