import { useDispatch } from 'react-redux';
import StyledWrapper from './StyledWrapper';
import {
  IconTrash,
  IconFile,
  IconFileImport,
  IconAlertCircle,
  IconFolder
} from '@tabler/icons';
import { getBasename } from 'utils/common/path';
import { Tooltip } from 'react-tooltip';
import useProtoFileManagement from '../../../hooks/useProtoFileManagement';
import { saveCollectionSettings } from 'providers/ReduxStore/slices/collections/actions';
import Button from 'ui/Button';

const ProtobufSettings = ({
  collection
}: any) => {
  const dispatch = useDispatch();
  const {
    protoFiles,
    importPaths,
    addProtoFileToCollection,
    addImportPathToCollection,
    toggleImportPath,
    browseForProtoFile,
    browseForImportDirectory,
    removeProtoFileFromCollection,
    removeImportPathFromCollection,
    replaceImportPathInCollection,
    replaceProtoFileInCollection
  } = useProtoFileManagement(collection);

  const handleSave = () => dispatch(saveCollectionSettings(collection.uid));

  const handleRemoveProtoFile = async (index: any) => {
    await removeProtoFileFromCollection(index);
  };

  const handleBrowseClick = async () => {
    const result = await browseForProtoFile();
    if (result.success && result.filePath) {
      await addProtoFileToCollection(result.filePath);
    }
  };

  const handleReplaceProtoFile = async (index: any) => {
    const result = await browseForProtoFile();
    if (result.success && result.filePath) {
      await replaceProtoFileInCollection(index, result.filePath);
    }
  };

  const handleReplaceImportPath = async (index: any) => {
    const result = await browseForImportDirectory();
    if (result.success && result.directoryPath) {
      await replaceImportPathInCollection(index, result.directoryPath);
    }
  };

  const getImportPath = async () => {
    const result = await browseForImportDirectory();
    if (result.success && result.directoryPath) {
      await addImportPathToCollection(result.directoryPath);
    }
  };

  const handleRemoveImportPath = async (index: any) => {
    await removeImportPathFromCollection(index);
  };

  const handleToggleImportPath = async (index: any) => {
    await toggleImportPath(index);
  };

  const handleBrowseImportPathClick = () => {
    getImportPath();
  };

  return (
    <StyledWrapper className="h-full w-full">
      <div className="mb-6" data-testid="protobuf-proto-files-section">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center">
            <label className="flex items-center" htmlFor="protoFiles">
              Proto Files (
              {protoFiles.length}
              )
              <span id="proto-files-tooltip" className="ml-2">
                <IconAlertCircle size={16} className="tooltip-icon" />
              </span>
              <Tooltip
                anchorId="proto-files-tooltip"
                className="tooltip-mod font-normal"
                html="Keep your proto files within the collection folder or the corresponding git repository to ensure paths remain valid when sharing the collection."
              />
            </label>
          </div>
        </div>

        <div>
          {protoFiles.some((file: any) => !file.exists) && (
            <div className="error-message text-xs mb-2 flex items-center p-2" data-testid="protobuf-invalid-files-message">
              <IconAlertCircle size={14} className="mr-1" />
              Some proto files cannot be found. Use the replace option to update their locations.
            </div>
          )}

          <table className="w-full border-collapse" data-testid="protobuf-proto-files-table">
            <thead>
              <tr>
                <th>
                  File
                </th>
                <th>
                  Path
                </th>
                <th className="text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {protoFiles.length === 0 ? (
                <tr>
                  <td colSpan={3} className="text-center">
                    <div className="empty-state flex flex-col items-center">
                      <IconFile size={24} className="empty-icon mb-2" />
                      <span className="empty-text">No proto files added</span>
                    </div>
                  </td>
                </tr>
              ) : (
                protoFiles.map((file: any, index: any) => {
                  const isValid = file.exists;

                  return (
                    <tr key={index}>
                      <td>
                        <div className="flex items-center">
                          <IconFile size={16} className="file-icon mr-2" />
                          <span className="file-name" data-testid={`protobuf-proto-file-name-${index}`}>
                            {getBasename(collection.pathname, file.path)}
                          </span>
                          {!isValid && <IconAlertCircle size={12} className="invalid-indicator ml-2" />}
                        </div>
                      </td>
                      <td>
                        <div className="path-text">
                          {file.path}
                        </div>
                      </td>
                      <td className="text-right">
                        <div className="flex items-center justify-end space-x-1">
                          {!isValid && (
                            <button
                              type="button"
                              onClick={() => handleReplaceProtoFile(index)}
                              className="action-button replace-button"
                              title="Replace file"
                            >
                              <IconFileImport size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveProtoFile(index)}
                            className="action-button remove-button"
                            title="Remove file"
                            data-testid={`protobuf-remove-file-button-${index}`}
                          >
                            <IconTrash size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          <button type="button" className="btn-add-param text-link pr-2 py-3 mt-2 select-none" onClick={handleBrowseClick} data-testid="protobuf-add-file-button">
            + Add Proto File
          </button>
        </div>
      </div>

      <div className="mb-6" data-testid="protobuf-import-paths-section">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center">
            <label className="flex items-center" htmlFor="importPaths">
              Import Paths (
              {importPaths.length}
              )
              <span id="import-paths-tooltip" className="ml-2">
                <IconAlertCircle size={16} className="tooltip-icon" />
              </span>
              <Tooltip
                anchorId="import-paths-tooltip"
                className="tooltip-mod font-normal"
                html="Add directories that contain proto files to be imported. These paths help resolve import statements in your proto files."
              />
            </label>
          </div>
        </div>

        <div>
          {importPaths.some((path: any) => !path.exists) && (
            <div className="error-message text-xs mb-2 flex items-center p-2" data-testid="protobuf-invalid-import-paths-message">
              <IconAlertCircle size={14} className="mr-1" />
              Some import paths cannot be found at their specified locations.
            </div>
          )}

          <table className="w-full border-collapse" data-testid="protobuf-import-paths-table">
            <thead>
              <tr>
                <th>
                </th>
                <th>
                  Directory
                </th>
                <th>
                  Path
                </th>
                <th className="text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {importPaths.length === 0 ? (
                <tr>
                  <td colSpan={4} className="text-center">
                    <div className="empty-state flex flex-col items-center">
                      <IconFolder size={24} className="empty-icon mb-2" />
                      <span className="empty-text">No import paths added</span>
                    </div>
                  </td>
                </tr>
              ) : (
                importPaths.map((importPath: any, index: any) => {
                  const isValid = importPath.exists;

                  return (
                    <tr key={index}>
                      <td>
                        <input
                          type="checkbox"
                          checked={importPath.enabled}
                          onChange={() => handleToggleImportPath(index)}
                          className="h-4 w-4"
                          title={importPath.enabled ? 'Disable this import path' : 'Enable this import path'}
                          data-testid={`protobuf-import-path-checkbox-${index}`}
                        />
                      </td>
                      <td>
                        <div className="flex items-center">
                          <IconFolder size={16} className="folder-icon mr-2" />
                          <span className="directory-name">
                            {getBasename(collection.pathname, importPath.path)}
                          </span>
                          {!isValid && <IconAlertCircle size={12} className="invalid-indicator ml-2" />}
                        </div>
                      </td>
                      <td>
                        <div className="path-text">
                          {importPath.path}
                        </div>
                      </td>
                      <td className="text-right">
                        <div className="flex items-center justify-end space-x-1">
                          {!isValid && (
                            <button
                              type="button"
                              onClick={() => handleReplaceImportPath(index)}
                              className="action-button replace-button"
                              title="Replace directory"
                            >
                              <IconFileImport size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveImportPath(index)}
                            className="action-button remove-button"
                            title="Remove import path"
                            data-testid={`protobuf-remove-import-path-button-${index}`}
                          >
                            <IconTrash size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          <button type="button" className="btn-add-param text-link pr-2 py-3 mt-2 select-none" onClick={handleBrowseImportPathClick} data-testid="protobuf-add-import-path-button">
            + Add Import Path
          </button>
        </div>
      </div>

      <div className="mt-6">
        <Button type="button" size="sm" onClick={handleSave} data-testid="collection-settings-protobuf-save">
          Save
        </Button>
      </div>

    </StyledWrapper>
  );
};

export default ProtobufSettings;
