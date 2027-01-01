import type { Frame, Page, Locator, FrameLocator } from '@playwright/test';
import type { Sidebar, SidebarLocators } from './sidebar';

/**
 * Centralised Playwright locators for the e2e suite.
 *
 * Bruno's UI runs inside VS Code webview iframes, so the factory takes a `Frame`
 * (or `Page`). It also accepts a `Locator` so callers can scope lookups to a row,
 * or a `FrameLocator` such as `activeEditor(page)` for the pane currently shown.
 */
export type FrameLike = Frame | Page | Locator | FrameLocator;

type PageLocators = ReturnType<typeof buildLocators>;

/**
 * Given the sidebar driver, the groups look in the whole window and a `sidebar`
 * group comes from the driver, which knows the tree's rows. Given a frame,
 * there is no sidebar to look in, so there is no `sidebar` group.
 */
export function buildCommonLocators(sidebar: Sidebar): PageLocators & { sidebar: SidebarLocators };
export function buildCommonLocators(frame: FrameLike): PageLocators;
export function buildCommonLocators(frame: FrameLike | Sidebar): PageLocators & { sidebar?: SidebarLocators } {
  // The driver is told apart by shape: a value import of its class here would be a cycle, as it imports this file.
  if ('locators' in frame && 'collectionAction' in frame) {
    return { ...buildLocators(frame.page), sidebar: frame.locators };
  }
  return buildLocators(frame);
}

const buildLocators = (frame: FrameLike) => ({
  saveButton: () => frame.getByRole('button', { name: 'Save' }),
  toast: (text: string) => frame.getByRole('status').filter({ hasText: text }),
  collectionSettings: {
    container: () => frame.getByTestId('collection-settings'),
    // Overview → Requests line, e.g. "2 requests in collection".
    requestsInfo: () => frame.getByTestId('collection-requests-count'),
    requestsNotLoaded: () => frame.getByTestId('collection-requests-not-loaded'),
    saveButton: (tab: string) => frame.getByTestId(`collection-settings-${tab}-save`),
    preRequestVarsTable: () => frame.getByTestId('collection-vars-req'),
    headersTable: () => frame.getByTestId('collection-headers')
  },
  environments: {
    // Environment picker in the collection toolbar.
    selectorTrigger: () => frame.getByTestId('environment-selector-trigger'),
    // Names shown on the trigger; absent while nothing is selected.
    activeName: () => frame.getByTestId('active-collection-environment'),
    activeGlobalName: () => frame.getByTestId('active-global-environment'),
    inactiveLabel: () => frame.getByTestId('no-active-environment'),
    scopeTab: (scope: 'collection' | 'global') => frame.getByTestId(`env-tab-${scope}`),
    dropdownItem: (name: string) => frame.getByTestId(`environment-dropdown-item-${name}`),
    noEnvironmentOption: () => frame.getByTestId('environment-list-no-environment'),
    emptyState: () => frame.getByTestId('environment-list-empty-state'),
    configureButton: () => frame.getByTestId('environment-configure-button'),
    settingsList: () => frame.getByTestId('environments-list'),
    settingsItem: (name: string) => frame.getByTestId(`environment-item-${name}`),
    newVariableName: () => frame.getByTestId('env-var-name-new'),
    activeCheckmark: (name: string) => frame.getByTestId(`environment-item-${name}`).getByTestId('environment-active-checkmark')
  },
  // The Global Environments screen, a panel of its own.
  globalEnvironments: {
    emptyState: () => frame.getByTestId('global-environments-empty-state'),
    // On the empty screen, and in the list's header once there is a list.
    create: () => frame.getByTestId('create-global-environment'),
    importFromEmptyState: () => frame.getByTestId('import-global-environment'),
    import: () => frame.getByTestId('import-global-environments'),
    export: () => frame.getByTestId('export-global-environments'),
    list: () => frame.getByTestId('environments-list'),
    items: () => frame.getByTestId('environments-list').getByRole('listitem'),
    item: (name: string) => frame.getByTestId(`environment-item-${name}`),
    itemName: (name: string) => frame.getByTestId(`environment-item-${name}`).getByRole('button', { name, exact: true }),
    // The name of the environment whose variables are shown.
    selectedItemName: (name: string) => frame.getByTestId(`environment-item-${name}`).locator('button[aria-current="true"]'),
    activate: (name: string) => frame.getByTestId(`environment-activate-${name}`),
    activeCheckmark: (name: string) => frame.getByTestId(`environment-item-${name}`).getByTestId('environment-active-checkmark'),
    unsavedMark: (name: string) => frame.getByTestId(`environment-unsaved-${name}`),
    title: () => frame.getByTestId('environment-title'),
    action: (action: 'rename' | 'copy' | 'delete') => frame.getByTestId(`${action}-global-environment`),
    newVariableName: () => frame.getByTestId('env-var-name-new'),
    variableRow: (name: string) => frame.getByTestId(`env-var-row-${name}`),
    variableValue: (name: string) => frame.getByTestId(`env-var-value-${name}`).locator('.CodeMirror'),
    variableSecret: (name: string) => frame.getByTestId(`env-var-secret-${name}`),
    save: () => frame.getByTestId('save-env')
  },
  dotEnv: {
    section: () => frame.getByTestId('dotenv-files-section'),
    createFile: () => frame.getByTestId('create-dotenv-file'),
    file: (filename: string) => frame.getByTestId(`dotenv-file-${filename}`),
    varRow: (name: string) => frame.getByTestId(`dotenv-var-row-${name}`),
    varNameInputs: () => frame.locator('[data-testid^="dotenv-var-row-"] input[type="text"]'),
    viewTable: () => frame.getByTestId('dotenv-view-table'),
    viewRaw: () => frame.getByTestId('dotenv-view-raw'),
    rawEditor: () => frame.getByTestId('dotenv-raw-editor').locator('.CodeMirror'),
    save: () => frame.getByTestId('save-dotenv'),
    saveRaw: () => frame.getByTestId('save-dotenv-raw'),
    deleteFile: () => frame.getByTestId('delete-dotenv-file')
  },
  requestUrl: {
    editor: () => frame.locator('#request-url'),
    highlightedToken: (name: string) =>
      frame
        .locator('#request-url .CodeMirror span.cm-variable-valid, #request-url .CodeMirror span.cm-variable-invalid')
        .filter({ hasText: name })
        .first()
  },
  // Var-info hover popover shown over a highlighted token.
  varPopover: {
    // A dismissed popover lingers for its fade, so a re-hover can briefly leave two.
    all: () => frame.locator('.CodeMirror-brunoVarInfo'),
    container: () => frame.locator('.CodeMirror-brunoVarInfo').last(),
    editableDisplay: () => frame.locator('.CodeMirror-brunoVarInfo').last().locator('.var-value-editable-display'),
    editor: () => frame.locator('.CodeMirror-brunoVarInfo .var-value-editor .CodeMirror'),
    editorFocused: () => frame.locator('.CodeMirror-brunoVarInfo .var-value-editor .CodeMirror-focused'),
    editorLine: () => frame.locator('.CodeMirror-brunoVarInfo .var-value-editor .CodeMirror-line').first()
  },
  paramsTable: {
    // Value cell of the path-params table.
    pathValueCell: () =>
      frame
        .getByTestId('path-params-table')
        .getByTestId('column-value-0')
        .locator('.CodeMirror-line')
        .first(),
    pathDescriptionEditor: () =>
      frame.getByTestId('path-params-table').getByTestId('column-description-0').locator('.CodeMirror'),
    queryValueEditor: (rowIndex: number) =>
      frame.getByTestId('query-params').getByTestId(`column-value-${rowIndex}`).locator('.CodeMirror'),
    queryDescriptionEditor: (rowIndex: number) =>
      frame.getByTestId('query-params').getByTestId(`column-description-${rowIndex}`).locator('.CodeMirror')
  },
  // Bulk editor of the query params table.
  bulkEdit: {
    toggle: () => frame.getByTestId('bulk-edit-toggle'),
    keyValueToggle: () => frame.getByTestId('key-value-edit-toggle'),
    editor: () => frame.getByTestId('bulk-edit-editor').locator('.CodeMirror')
  },
  // The "+" transient-request menu on a collection row.
  newRequestMenu: {
    addButton: (collectionName: string) => frame.getByTestId(`collection-new-request-${collectionName}`),
    // Menu option by request type: http | graphql | grpc | ws.
    option: (collectionName: string, type: string) => frame.getByTestId(`collection-new-request-${collectionName}-new-${type}`)
  },
  // VS Code workbench UI (not a webview) — pass the page to the factory.
  workbench: {
    sidebarTitle: () => frame.locator('.part.sidebar .composite.title h2'),
    editorTab: (title: string) => frame.locator('.tabs-container .tab').filter({ hasText: title }),
    editorTabClose: (title: string) =>
      frame.locator('.tabs-container .tab').filter({ hasText: title }).locator('.tab-actions .action-label'),
    editorTitleAction: (label: string) => frame.locator('.editor-actions').getByLabel(label),
    textEditor: () => frame.locator('.editor-instance .monaco-editor .view-lines'),
    dialog: () => frame.locator('.monaco-dialog-box'),
    contextMenu: () => frame.locator('.context-view .monaco-menu'),
    contextMenuItem: (label: string) => frame.locator('.context-view .monaco-menu').getByRole('menuitem', { name: label, exact: true }),
    statusBarItem: (name: string) => frame.locator('.statusbar').getByRole('button', { name, exact: true }),
    dialogButton: (label: string) => frame.locator('.monaco-dialog-box').getByRole('button', { name: label, exact: true }),
    // The line under an input box: its prompt, or why the text typed in cannot be taken.
    quickInputMessage: () => frame.locator('.quick-input-widget .quick-input-message'),
    quickInput: () => frame.locator('.quick-input-widget'),
    getQuickInputByLabel: (label: string) => frame.locator('.quick-input-list .monaco-list-row', { hasText: label }),
    // A quick pick entry by its whole label, where one label is the start of another.
    quickPickItem: (label: string) =>
      frame.locator('.quick-input-list .monaco-list-row').filter({ has: frame.getByText(label, { exact: true }) }),
    // The box that ticks or clears every entry of a quick pick that takes several.
    quickPickToggleAll: () => frame.locator('.quick-input-widget').getByRole('checkbox').first(),
    quickInputBox: () => frame.locator('.quick-input-widget .quick-input-box input'),
    notificationToasts: () => frame.locator('.notifications-toasts .notification-toast'),
    getNotificationToastByText: (text: string, exact = false) =>
      frame.locator('.notifications-toasts .notification-toast').filter({ has: frame.getByText(text, { exact }) }),
    notificationToastAction: (text: string, actionLabel: string | RegExp) =>
      frame.locator('.notifications-toasts .notification-toast').filter({ hasText: text }).getByRole('button', { name: actionLabel })
  },
  // New Request panel form.
  newRequest: {
    container: () => frame.getByTestId('new-request-container'),
    typeOption: (type: string) => frame.locator('.request-type-option').filter({ hasText: type }),
    methodSelector: () => frame.locator('.method-selector-container .method-selector'),
    methodOption: (method: string) => frame.getByTestId(`new-request-method-${method.toLowerCase()}`),
    nameInput: () => frame.locator('#requestName'),
    urlEditor: () => frame.locator('.url-input-container .CodeMirror'),
    submit: () => frame.locator('button[type="submit"]').filter({ hasText: 'Create Request' })
  },
  // Request-editor tabs (Params / Body / Headers / Auth / Vars …).
  tabs: {
    // Request-pane tab; the response pane reuses keys like `headers`.
    byKey: (key: string) => {
      return frame
        .getByTestId(`request-pane-tabs-${key}`)
        .or(frame.getByTestId(`grpc-request-tab-${key}`))
        .or(frame.getByTestId(`ws-request-tab-${key}`));
    },
    byText: (text: string) => frame.locator('div[role="tab"]').filter({ hasText: text }),
    more: () => frame.locator('.more-tabs')
  },
  // Key/value EditableTable (headers, params, vars). Cell lookups take the row index
  // and are meant to be scoped to a table, e.g. buildCommonLocators(table).editableTable.
  editableTable: {
    rows: (tableId: string) => frame.getByTestId(tableId).locator('tbody tr'),
    columnNameEditor: (rowIndex: number) => frame.getByTestId(`column-name-${rowIndex}`).locator('.CodeMirror'),
    columnNameInput: (rowIndex: number) => frame.getByTestId(`column-name-${rowIndex}`).locator('input'),
    columnValueEditor: (rowIndex: number) => frame.getByTestId(`column-value-${rowIndex}`).locator('.CodeMirror'),
    columnCheckbox: (rowIndex: number) => frame.getByTestId(`column-checkbox-${rowIndex}`)
  },
  varsTable: {
    table: (scope: 'request' | 'collection' | 'folder', kind: 'req' | 'res' = 'req') => frame.getByTestId(`${scope}-vars-${kind}`),
    rows: (scope: 'request' | 'collection' | 'folder', kind: 'req' | 'res' = 'req') =>
      frame.getByTestId(`${scope}-vars-${kind}`).locator('tbody tr')
  },
  headersTable: (scope: 'request' | 'collection' | 'folder') => frame.getByTestId(`${scope}-headers`),
  auth: {
    modeSelector: () => frame.locator('[data-testid$="-auth-mode"]'),
    inheritedMode: () => frame.locator('.inherit-mode-text'),
    bearerTokenEditor: (itemType: 'collection' | 'folder' | 'request') => frame.getByTestId(`${itemType}-auth-bearer-token`).locator('.CodeMirror'),
    basicUsernameEditor: (itemType: 'collection' | 'folder' | 'request') => frame.getByTestId(`${itemType}-auth-basic-username`).locator('.CodeMirror'),
    basicPasswordEditor: (itemType: 'collection' | 'folder' | 'request') => frame.getByTestId(`${itemType}-auth-basic-password`).locator('.CodeMirror'),
    awsAccessKeyIdEditor: () => frame.getByTestId('auth-awsv4-access-key-id').locator('.CodeMirror'),
    awsSecretAccessKeyEditor: () => frame.getByTestId('auth-awsv4-secret-access-key').locator('.CodeMirror'),
    awsServiceEditor: () => frame.getByTestId('auth-awsv4-service').locator('.CodeMirror'),
    awsRegionEditor: () => frame.getByTestId('auth-awsv4-region').locator('.CodeMirror'),
    editorByLabel: (label: string) => frame.locator(`label:text-is("${label}") + .single-line-editor-wrapper .CodeMirror`),
    apiKeyPlacement: () => frame.getByTestId('auth-apikey-placement')
  },
  requestPane: () => frame.getByTestId('request-pane'),
  itemPane: () => frame.getByTestId(/^(request-pane|folder-settings|collection-settings)$/),
  responsePane: () => frame.getByTestId('response-pane'),
  paneTabs: {
    collectionSettingsTab: (key: string) => frame.getByTestId('collection-settings').locator(`[role="tab"].${key}`),
    folderSettingsTab: (key: string) => frame.getByTestId('folder-settings').locator(`[role="tab"].${key}`)
  },
  timeline: {
    lastItem: () => frame.getByTestId('timeline-entry').first(),
    itemHeader: (item: Locator) => item.getByTestId('timeline-item-header'),
    requestPanel: (item: Locator) => item.getByTestId('timeline-panel-request'),
    networkTab: (item: Locator) => item.getByRole('button', { name: 'Network', exact: true }),
    networkPanel: (item: Locator) => item.getByTestId('timeline-panel-network'),
    tab: (item: Locator, label: string) => item.getByTestId(`timeline-tab-${label.toLowerCase()}`),
    panel: (item: Locator, label: string) => item.getByTestId(`timeline-panel-${label.toLowerCase()}`)
  },
  body: {
    modeSelector: () => frame.locator('.body-mode-selector'),
    modeOption: (name: string) => frame.getByText(name, { exact: true }),
    editor: () => frame.locator('.CodeMirror-wrap')
  },
  // Body-mode dropdown addressed by test id, plus the File / Binary row controls.
  requestBody: {
    modeSelector: () => frame.getByTestId('body-mode'),
    modeOption: (mode: string) => frame.getByTestId(`body-mode-${mode}`),
    addFile: () => frame.getByTestId('body-file-add'),
    selectFile: () => frame.getByTestId('file-picker-button').first(),
    selectedFileName: () => frame.getByTestId('file-picker-file-name').first()
  },
  requestSettings: {
    tagInput: () => frame.getByTestId('tag-input'),
    tag: (tag: string) => frame.getByRole('button', { name: tag })
  },
  oauth2: {
    authModeSelector: () => frame.getByTestId('oauth2-auth-mode-selector'),
    grantTypeSelector: () => frame.getByTestId('oauth2-grant-type-selector'),
    credentialsPlacementSelector: () => frame.getByTestId('oauth2-client-credentials-placement-selector'),
    passwordCredentialsPlacementSelector: () => frame.getByTestId('oauth2-password-credentials-placement-selector'),
    tokenPlacementSelector: () => frame.getByTestId('oauth2-token-placement-selector'),
    field: (key: string) => frame.getByTestId(`oauth2-field-${key}`),
    getTokenBtn: () => frame.getByTestId('oauth2-get-token-btn'),
    tokenTitle: () => frame.getByTestId('oauth2-token-title')
  },
  graphql: {
    queryEditor: () => frame.locator('.graphiql-container .CodeMirror'),
    variablesEditor: () => frame.locator('.CodeMirror-wrap').first()
  },
  grpc: {
    queryUrlContainer: () => frame.getByTestId('grpc-query-url-container'),
    protoDropdownIcon: () => frame.getByTestId('grpc-proto-file-dropdown-icon'),
    browseButton: () => frame.locator('.browse-button').filter({ hasText: 'Browse' }),
    modeToggleLabel: () => frame.getByTestId('grpc-mode-toggle').locator('label[for="toggle-switch"]'),
    methodDropdownTrigger: () => frame.getByTestId('grpc-method-dropdown-trigger'),
    methodsList: () => frame.getByTestId('grpc-methods-list'),
    methodsSearchInput: () => frame.getByTestId('grpc-methods-search-input'),
    methodItems: () => frame.getByTestId(/^grpc-method-item-/),
    methodItem: (methodName: string) => frame.getByTestId(`grpc-method-item-${methodName}`),
    methodsEmptyState: () => frame.getByTestId('grpc-methods-empty-state'),
    selectedMethodName: () => frame.getByTestId('selected-grpc-method-name'),
    messageEditor: () => frame.getByTestId('grpc-messages-container').locator('.CodeMirror-wrap').first(),
    messages: () => frame.getByTestId('grpc-messages-container').locator('.message-container'),
    addMessageButton: () => frame.getByTestId('grpc-add-message-button'),
    refreshMethodsIcon: () => frame.getByTestId('refresh-methods-icon'),
    sendRequestButton: () => frame.getByTestId('grpc-send-request-button'),
    responseStatusCode: () => frame.getByTestId('grpc-response-status-code'),
    responseContent: () => frame.getByTestId('grpc-response-content'),
    errorMessage: () => frame.getByTestId('grpc-response-content').locator('.error-message')
  },
  // Modal that asks the user for {{?prompt}} values before a request is sent.
  promptVariables: {
    modal: () => frame.getByTestId('prompt-variables-modal-content'),
    input: (index: number) => frame.getByTestId(`prompt-variable-input-${index}`),
    // One container per unique prompt — used to assert how many prompts were asked.
    inputContainers: () => frame.getByTestId(/^prompt-variable-input-container-/),
    continueButton: () => frame.locator('.submit').filter({ hasText: 'Continue' })
  },
  response: {
    statusCode: () => frame.getByTestId('response-status-code'),
    previewContainer: () => frame.getByTestId('response-preview-container'),
    loadingOverlay: () => frame.getByTestId('response-loading-overlay'),
    body: () => frame.getByTestId('response-status-code').locator('..'),
    error: () => frame.getByTestId('response-error'),
    scriptError: () => frame.getByTestId('script-error-card').or(frame.getByTestId('script-error-icon')),
    actionButton: (action: string) => frame.getByTestId(`response-${action}-btn`),
    actionsMenu: () => frame.getByTestId('response-actions-menu'),
    actionsMenuItem: (id: string) => frame.getByTestId(`response-actions-menu-${id}`)
  },
  clientCerts: {
    emptyMessage: () => frame.getByText('No client certificates added'),
    row: (index: number) => frame.getByTestId(`client-cert-row-${index}`),
    domainInput: () => frame.getByTestId('client-cert-domain'),
    pfxRadio: () => frame.getByTestId('client-cert-type-pfx'),
    filePicker: (field: string) => frame.getByTestId(`client-cert-file-${field}`),
    pickedFile: (field: string) => frame.getByTestId(`client-cert-file-name-${field}`),
    passphraseEditor: () => frame.getByTestId('client-cert-passphrase').locator('.CodeMirror'),
    addButton: () => frame.getByTestId('add-client-cert'),
    saveButton: () => frame.getByTestId('collection-settings-client-certs-save')
  },
  modal: {
    confirm: () => frame.getByTestId('modal-confirm-button'),
    cancel: () => frame.getByTestId('modal-cancel-button')
  },
  // A dropdown menu item, by its visible text.
  dropdownItem: (text: string) => frame.locator('.dropdown-item').filter({ hasText: text }),
  // Send/run control shared by HTTP, GraphQL, WS and gRPC editors.
  sendRequest: () => frame.locator('#send-request'),
  ws: {
    // "Connect" control in the URL bar (present only while disconnected).
    connectButton: () => frame.getByTestId('ws-connect-button'),
    urlEditor: () => frame.getByTestId('ws-request-url').locator('.CodeMirror'),
    runButton: () => frame.getByTestId('run-button'),
    // Strip shown once the socket is connected.
    connectionStatusStrip: () => frame.locator('.connection-status-strip:not(.disconnecting)'),
    // Text of an incoming message in the WS response pane.
    incomingMessage: () => frame.locator('.ws-message.ws-incoming .message-content'),
    errorMessage: () => frame.locator('.ws-message.ws-error .message-content'),
    prettifyAll: () => frame.getByTestId('ws-prettify-all')
  },
  // WebSocket body messages, by position in the list.
  wsMessages: {
    addButton: () => frame.getByTestId('ws-add-message'),
    items: () => frame.getByTestId(/^ws-message-\d+$/),
    item: (index: number) => frame.getByTestId(`ws-message-${index}`),
    header: (index: number) => frame.getByTestId(`ws-message-header-${index}`),
    label: (index: number) => frame.getByTestId(`ws-message-label-${index}`),
    nameInput: (index: number) => frame.getByTestId(`ws-message-name-input-${index}`),
    editor: (index: number) => frame.getByTestId(`ws-message-body-${index}`).locator('.CodeMirror'),
    sendButton: (index: number) => frame.getByTestId(`ws-send-msg-${index}`),
    deleteButton: (index: number) => frame.getByTestId(`ws-delete-msg-${index}`)
  },
  runner: {
    runCollectionButton: () => frame.getByRole('button', { name: 'Run Collection' }),
    runAgainButton: () => frame.getByRole('button', { name: 'Run Again' }),
    delayInput: () => frame.getByRole('spinbutton'),
    filterByTagsRadio: () => frame.getByLabel('Filter requests with tags'),
    // Both fields share data-testid="tag-input". Scope each one to its label so the id resolves to one element.
    includeTagInput: () =>
      frame.getByText('Included tags:', { exact: true }).locator('..').getByTestId('tag-input'),
    excludeTagInput: () =>
      frame.getByText('Excluded tags:', { exact: true }).locator('..').getByTestId('tag-input'),
    // Request Settings has a single tag field, so the id is unique there.
    requestTagInput: () => frame.getByTestId('tag-input'),
    // CodeMirror's hint list has no role or test id.
    tagSuggestionList: () => frame.locator('.CodeMirror-hints'),
    tagChipButton: (tag: string) => frame.getByRole('button', { name: tag }),
    savedToastText: () => frame.getByText('Request saved successfully'),
    requestCountText: () => frame.getByText(/requests in this collection/),
    // Result block has no test id; the name and status sit together in this display.
    resultDisplay: (name: string) => frame.locator('.item-path').filter({ hasText: name }),
    resultByPath: (requestPath: string) => frame.getByTestId(`runner-result-${requestPath}`),
    filterButton: (label: 'All' | 'Passed' | 'Failed' | 'Skipped') =>
      frame.getByRole('button', { name: label })
  },
  logs: {
    container: () => frame.getByTestId('bruno-logs-container'),
    clearButton: () => frame.getByRole('button', { name: 'Clear' })
  },
  sandboxMode: {
    selector: () => frame.getByTestId('sandbox-mode-selector'),
    option: (mode: 'safe' | 'developer') => frame.getByTestId(`sandbox-mode-${mode}`)
  },
  preferences: {
    root: () => frame.getByTestId('preferences'),
    tab: (name: 'General' | 'About') => frame.getByRole('tab', { name }),
    timeoutInput: () => frame.locator('#timeout'),
    sslVerification: () => frame.getByLabel('SSL/TLS Certificate Verification'),
    storeCookies: () => frame.getByLabel('Store Cookies Automatically'),
    sendCookies: () => frame.getByLabel('Send Cookies Automatically'),
    autoSave: () => frame.getByLabel('Enable Auto Save'),
    autoSaveInterval: () => frame.locator('#autoSaveInterval'),
    error: () => frame.locator('.form-error'),
    about: () => frame.getByTestId('preferences-about'),
    aboutValue: (key: 'version' | 'os') => frame.getByTestId(`about-${key}`),
    copyDetails: () => frame.getByRole('button', { name: 'Copy Details' }),
    link: (name: string) => frame.getByRole('button', { name, exact: true })
  }
});
