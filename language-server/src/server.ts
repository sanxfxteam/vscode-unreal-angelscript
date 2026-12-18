'use strict';

import {
    IPCMessageReader, IPCMessageWriter, createConnection, Connection, TextDocuments,
    Diagnostic, DiagnosticSeverity, InitializeResult, TextDocumentPositionParams, CompletionItem,
    CompletionItemKind, SignatureHelp, Hover, DocumentSymbolParams, SymbolInformation,
    WorkspaceSymbolParams, Definition, ExecuteCommandParams, VersionedTextDocumentIdentifier, Location,
    TextDocumentSyncKind, SemanticTokensOptions, SemanticTokensLegend,
    SemanticTokensParams, SemanticTokens, SemanticTokensBuilder, ReferenceOptions, ReferenceParams,
    CodeLens, CodeLensParams, DocumentHighlight, DocumentHighlightKind, DocumentHighlightParams, DidOpenTextDocumentParams,
    RenameParams, WorkspaceEdit, ResponseError, PrepareRenameParams, Range, Position, Command, SemanticTokensDeltaParams,
    SemanticTokensDelta, TextDocumentItem,
    CodeActionParams,
    CodeAction,
    DidCloseTextDocumentParams,
    FileChangeType,
    DidChangeConfigurationParams, TextEdit,
    DocumentColorRegistrationOptions, DocumentColorParams, ColorInformation,
    ColorPresentationParams, ColorPresentation,
    TypeHierarchyItem, TypeHierarchyPrepareParams,
    TypeHierarchySupertypesParams, TypeHierarchySubtypesParams,
    WorkspaceSymbol, DocumentSymbol,
    InlayHint, InlayHintParams,
    InlineValue, InlineValueParams, WorkspaceFolder,
} from 'vscode-languageserver/node';
import { TextDocument, TextDocumentContentChangeEvent } from 'vscode-languageserver-textdocument';

import { Socket } from 'net';
import { URI } from 'vscode-uri'

import * as scriptfiles from './as_parser';
import * as parsedcompletion from './parsed_completion';
import * as typedb from './database';
import * as scriptreferences from './references';
import * as scriptoccurances from './highlight_occurances';
import * as scriptsemantics from './semantic_highlighting';
import * as scriptsymbols from './symbols';
import * as scriptdiagnostics from './ls_diagnostics';
import * as scriptlenses from './code_lenses';
import * as scriptactions from './code_actions';
import * as generatedcode from './generated_code';
import * as assets from './assets';
import * as inlayhints from './inlay_hints';
import * as inlinevalues from './inline_values';
import * as colorpicker from './color_picker';
import * as typehierarchy from './type_hierarchy';
import * as api_docs from './api_docs';
import * as fs from 'fs';
import * as path from 'path';
import {glob} from 'glob';
const minimatch : (path : string, pattern : string, options? : any) => boolean = require('minimatch');

import {
    Message, MessageType, readMessages, buildGoTo,
    buildDisconnect, buildOpenAssets, buildCreateBlueprint
} from './unreal-buffers';

// Create a connection for the server.
//
// If we have a Node IPC send function available, use that, otherwise use stdio
// to be used as a standalone lsp client.
const ipcSendAvailble = typeof process.send === 'function';
let connection: Connection = ipcSendAvailble
    ? createConnection(new IPCMessageReader(process), new IPCMessageWriter(process))
    : createConnection(process.stdin, process.stdout);

// Create a connection to unreal
let unreal : Socket;

const hostname = "127.0.0.1";
let port : number = 27099;

let ParseQueue : Array<scriptfiles.ASModule> = [];
let ParseQueueIndex = 0;
let LoadQueue : Array<scriptfiles.ASModule> = [];
let LoadQueueIndex = 0;
let PostProcessTypesQueue : Array<scriptfiles.ASModule> = [];
let PostProcessTypesQueueIndex = 0;
let ResolveQueue : Array<scriptfiles.ASModule> = [];
let ResolveQueueIndex = 0;
let IsServicingQueues = false;

let ReceivingTypesTimeout : any = null;
let SetTypeTimeout = false;
let UnrealTypesTimedOut = false;

let settings : any = null;
let reconnectTimeoutId : any = undefined;

function connect_unreal()
{
    // connection.console.log('Connecting to unreal editor on port '+port);

    if (reconnectTimeoutId)
    {
        clearTimeout(reconnectTimeoutId);
        reconnectTimeoutId = undefined;
    }

    if (unreal != null)
    {
        unreal.removeAllListeners();
        unreal.write(buildDisconnect());
        unreal.destroy();
    }
    unreal = new Socket;

    unreal.on("data", function(data : Buffer) {
        let messages : Array<Message> = readMessages(data);
        for (let msg of messages)
        {
            if (msg.type == MessageType.Diagnostics)
            {
                let diagnostics: Diagnostic[] = [];

                // Based on https://en.wikipedia.org/wiki/File_URI_scheme,
                // file:/// should be on both platforms, but on Linux the path
                // begins with / while on Windows it is omitted. So we need to
                // add it here to make sure both platforms are valid.
                let localpath = msg.readString();
                let filename = (localpath[0] == '/') ? ("file://" + localpath) : ("file:///" + localpath);
                //connection.console.log('Diagnostics received: '+filename);

                let msgCount = msg.readInt();
                for (let i = 0; i < msgCount; ++i)
                {
                    let message = msg.readString();
                    let line = msg.readInt();
                    let char = msg.readInt();
                    let isError = msg.readBool();
                    let isInfo = msg.readBool();

                    if (isInfo)
                    {
                        let hasExisting : boolean = false;
                        for(let diag of diagnostics)
                        {
                            if (diag.range.start.line == line-1)
                                hasExisting = true;
                        }

                        if(!hasExisting)
                            continue;
                    }

                    if (line <= 0)
                        line = 1;

                    let diagnosic: Diagnostic = {
                        severity: isInfo ? DiagnosticSeverity.Information : (isError ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning),
                        range: {
                            start: { line: line-1, character: 0 },
                            end: { line: line-1, character: 10000 }
                        },
                        message: message,
                        source: 'as'
                    };
                    diagnostics.push(diagnosic);
                }

                scriptdiagnostics.UpdateCompileDiagnostics(filename, diagnostics);
            }
            else if(msg.type == MessageType.DebugDatabase)
            {
                let dbStr = msg.readString();
                let dbObj = JSON.parse(dbStr);
                typedb.AddTypesFromUnreal(dbObj);

                UnrealTypesTimedOut = false;
                if (ReceivingTypesTimeout)
                    clearTimeout(ReceivingTypesTimeout);
                ReceivingTypesTimeout = setTimeout(DetectUnrealTypeListTimeout, 1000);
            }
            else if(msg.type == MessageType.DebugDatabaseFinished)
            {
                if (ReceivingTypesTimeout)
                    clearTimeout(ReceivingTypesTimeout);
                typedb.FinishTypesFromUnreal();

                let scriptSettings = scriptfiles.GetScriptSettings()
                typedb.AddPrimitiveTypes(scriptSettings.floatIsFloat64);

                // Make sure no modules are resolved anymore
                ReResolveAllModules();
            }
            else if(msg.type == MessageType.AssetDatabase)
            {
                let version = msg.readInt();
                if (version == 1)
                {
                    let assetCount = msg.readInt();
                    for (let i = 0; i < assetCount; i += 2)
                    {
                        let assetPath = msg.readString();
                        let className = msg.readString();

                        if (className.length == 0)
                            assets.RemoveAsset(assetPath);
                        else
                            assets.AddAsset(assetPath, className);
                    }
                }
            }
            else if(msg.type == MessageType.AssetDatabaseInit)
            {
                // Remove all old asset info from the database, we're receiving new stuff
                assets.ClearDatabase();
            }
            else if(msg.type == MessageType.AssetDatabaseFinished)
            {
            }
            else if(msg.type == MessageType.DebugDatabaseSettings)
            {
                let version = msg.readInt();

                let scriptSettings = scriptfiles.GetScriptSettings()
                /* automaticImports = */ msg.readBool(); // Unused, non-automatic imports are no longer supported

                if (version >= 2)
                    scriptSettings.floatIsFloat64 = msg.readBool();
                if (version >= 3)
                    scriptSettings.useAngelscriptHaze = msg.readBool();
                scriptlenses.GetCodeLensSettings().engineSupportsCreateBlueprint = (version >= 4);
                if (version >= 5)
                {
                    scriptSettings.deprecateStaticClass = msg.readBool();
                    scriptSettings.disallowStaticClass = msg.readBool();
                }
                if (version >= 6)
                {
                    scriptSettings.exposeGlobalFunctions = msg.readBool();
                }
                if (version >= 7)
                {
                    scriptSettings.deprecateActorGenerics = msg.readBool();
                    scriptSettings.disallowActorGenerics = msg.readBool();
                }
            }
            else if(msg.type == MessageType.ReplaceAssetDefinition)
            {
                let assetName = msg.readString();
                let lineCount = msg.readInt();
                let lines : Array<string> = [];
                for (let i = 0; i < lineCount; i += 1)
                    lines.push(msg.readString());

                ReplaceScriptAssetDefinition(assetName, lines);
            }
        }
    });

    unreal.on("error", function() {
        // connection.console.log('Reconnecting to unreal due to error');
        if (unreal != null)
        {
            unreal.destroy();
            unreal = null;
            if (!reconnectTimeoutId)
                reconnectTimeoutId = setTimeout(connect_unreal, 5000);
        }
    });

    unreal.on("close", function() {
        // connection.console.log('Ceconnecting to unreal due to close');
        if (unreal != null)
        {
            unreal.destroy();
            unreal = null;
            if (!reconnectTimeoutId)
                reconnectTimeoutId = setTimeout(connect_unreal, 5000);
        }
    });

    unreal.connect(port, hostname, function()
    {
        // connection.console.log('Connection to unreal editor established.');
        setTimeout(function()
        {
            if (!unreal)
                return;
            let reqDb = Buffer.alloc(5);
            reqDb.writeUInt32LE(1, 0);
            reqDb.writeUInt8(MessageType.RequestDebugDatabase, 4);

            unreal.write(reqDb);
        }, 1000);
    });
}

connect_unreal();

// Create a simple text document manager. The text document manager
// supports full document sync only
// Make the text document manager listen on the connection
// for open, change and close text document events

let shouldSendDiagnosticRelatedInformation: boolean = false;
let RootUris : string[] = [];

// The package.json default of UnrealAngelscript.scriptIgnorePatterns, for clients that send no initializationOptions.
const DefaultScriptIgnorePatterns = ["**/Saved/**", "**/.plastic/**"];
let ScriptIgnorePatterns : string[] = DefaultScriptIgnorePatterns;
// The folders whose scripts are indexed (forward slashes, lower case), for the file watcher.
let IndexedRootPaths : string[] = [];
// False: files are read and pre-parsed at start, and parsed only when opened or needed (no project-wide diagnostics).
let ParseAllScripts = true;
// On demand: files parsed for searches are unparsed a while after the last one, when no search runs.
let ActiveSearches = 0;
let UnparseTimer : any = null;
const UnparseDelayMs = Number(process.env.AS_LS_UNPARSE_DELAY_MS) || 20000;

function ScheduleUnparse()
{
    if (ParseAllScripts)
        return;
    if (UnparseTimer)
        clearTimeout(UnparseTimer);
    UnparseTimer = setTimeout(function()
    {
        UnparseTimer = null;
        if (ActiveSearches != 0 || IsServicingQueues)
        {
            ScheduleUnparse();
            return;
        }
        let count = scriptfiles.UnparseUnneededModules();
        if (count != 0)
            connection.console.log("Unparsed " + count + " script files no open file needs");
    }, UnparseDelayMs);
}

// Runs a references or rename generator to its end; finish turns its result into the reply.
function RunSearch(generator : any, finish : (value : any) => any) : any
{
    if (!ParseAllScripts)
        ActiveSearches += 1;
    function step() : { done : boolean, value? : any }
    {
        let result : any;
        try
        {
            result = generator.next();
        }
        catch (error)
        {
            EndSearch();
            throw error;
        }
        if (result && (result.value || result.done))
        {
            EndSearch();
            return { done: true, value: result.value ? finish(result.value) : null };
        }
        return { done: false };
    }
    function EndSearch()
    {
        if (ParseAllScripts)
            return;
        ActiveSearches = Math.max(0, ActiveSearches - 1);
        ScheduleUnparse();
    }

    let first = step();
    if (first.done)
        return first.value;
    return new Promise((resolve, reject) => {
        let timerHandle = setInterval(function()
        {
            try
            {
                let next = step();
                if (next.done)
                {
                    clearInterval(timerHandle);
                    resolve(next.value);
                }
            }
            catch (error)
            {
                clearInterval(timerHandle);
                reject(error);
            }
        }, 1);
    });
}

// These should all be optional extras, i.e. the server should still function normally if it's undefined.
type InitializationOptions = {
    additionalScriptRootFolders?: WorkspaceFolder[],
    // The ignore patterns at start: the settings only arrive with the first didChangeConfiguration, after the index.
    scriptIgnorePatterns?: string[],
    // False (default): with several Unreal project folders in the workspace, only the first one is indexed.
    indexAllProjectRoots?: boolean,
    // False: parse a file only when it is opened or another file needs it; much less memory, diagnostics for open files only.
    parseAllScripts?: boolean,
} | undefined;

// An Unreal project folder: a .uproject in it or in one of its direct subfolders.
function IsUnrealProjectRoot(rootPath : string) : boolean
{
    try
    {
        let entries = fs.readdirSync(rootPath, { withFileTypes: true });
        if (entries.some(entry => entry.isFile() && entry.name.endsWith(".uproject")))
            return true;
        for (let entry of entries)
        {
            if (!entry.isDirectory() || entry.name.startsWith("."))
                continue;
            try
            {
                if (fs.readdirSync(path.join(rootPath, entry.name)).some(name => name.endsWith(".uproject")))
                    return true;
            }
            catch {}
        }
    }
    catch {}
    return false;
}

function NormalizePath(fsPath : string) : string
{
    return fsPath.replace(/\\/g, "/").toLowerCase();
}

// A watched file the initial index would not have read: outside the indexed folders, or matching an ignore pattern.
function IsSkippedScriptPath(fsPath : string) : boolean
{
    let normalized = NormalizePath(fsPath);
    if (IndexedRootPaths.length != 0 && !IndexedRootPaths.some(root => normalized.startsWith(root + "/")))
        return true;
    return ScriptIgnorePatterns.some(pattern => minimatch(normalized, pattern.toLowerCase(), { dot: true }));
}

// After the server has started the client sends an initialize request. The server receives
// in the passed params the rootPath of the workspace plus the client capabilities.
connection.onInitialize((_params): InitializeResult => {
    shouldSendDiagnosticRelatedInformation = _params.capabilities && _params.capabilities.textDocument && _params.capabilities.textDocument.publishDiagnostics && _params.capabilities.textDocument.publishDiagnostics.relatedInformation;

    let Roots = [];

    if (_params.workspaceFolders == null) {
        Roots.push(_params.rootPath);
        RootUris.push(decodeURIComponent(_params.rootUri));
    } else {
        for (let Workspace of _params.workspaceFolders) {
            Roots.push(URI.parse(Workspace.uri).fsPath);
            RootUris.push(decodeURIComponent(Workspace.uri));
        }
    }

    const initializationOptions = _params.initializationOptions as InitializationOptions;

    if (initializationOptions?.scriptIgnorePatterns)
        ScriptIgnorePatterns = initializationOptions.scriptIgnorePatterns;
    if (initializationOptions?.parseAllScripts === false)
    {
        ParseAllScripts = false;
        scriptfiles.SetParseOnDemand(true);
        connection.console.log("Parsing scripts on demand: diagnostics for open files only");
    }

    // Every project folder holds the same classes (git worktrees of one project): indexing several declares each class
    // once per folder, and the server only talks to one editor. Folders without a project are kept when none has one.
    if (!initializationOptions?.indexAllProjectRoots)
    {
        let projectRoots = Roots.filter(root => IsUnrealProjectRoot(root));
        if (projectRoots.length > 1)
            connection.console.log("Indexing only the first Unreal project folder " + projectRoots[0]
                + ", skipped: " + projectRoots.slice(1) + " (UnrealAngelscript.indexAllProjectRoots to index all)");
        if (projectRoots.length > 0)
            Roots = [projectRoots[0]];
    }

    const additionalFolders = initializationOptions?.additionalScriptRootFolders;
    if (additionalFolders) {
        for (let scriptRootPath of additionalFolders) {
            let uri = decodeURIComponent(scriptRootPath.uri);
            if (!RootUris.includes(uri)) {
                Roots.push(URI.parse(scriptRootPath.uri).fsPath);
                RootUris.push(uri);
            }
        }
    }

    connection.console.log("Workspace roots: " + Roots);
    connection.console.log("Script ignore patterns: " + ScriptIgnorePatterns);
    IndexedRootPaths = Roots.map(root => NormalizePath(root).replace(/\/$/, ""));

    //connection.console.log("RootPath: "+RootPath);
    //connection.console.log("RootUri: "+RootUri+" from "+_params.rootUri);

    // Initially read and parse all angelscript files in the workspace
    let GlobsRemaining = Roots.length;
    for (let RootPath of Roots)
    {
        let globOptions: glob.IOptions = {
            ignore: ScriptIgnorePatterns
        };
        glob(RootPath + "/**/*.as", globOptions, function (err: any, files: any)
        {
            for (let file of files)
            {
                let uri = getFileUri(file);
                let asmodule = scriptfiles.GetOrCreateModule(getModuleName(uri), file, uri);
                LoadQueue.push(asmodule);
            }

            GlobsRemaining -= 1;
            if (GlobsRemaining <= 0)
                TickQueues();
        });

        // Read templates
        glob(RootPath+"/.vscode/templates/*.as.template", null, function(err : any, files : any)
        {
            scriptlenses.LoadFileTemplates(files);
        });
    }

    setTimeout(DetectUnrealConnectionTimeout, 20000)

    return {
        capabilities: {
            // Tell the client that the server works in FULL text document sync mode
            textDocumentSync: {
                openClose: true,
                change: TextDocumentSyncKind.Incremental,
            },
            // Tell the client that the server support code complete
            completionProvider: {
                resolveProvider: true,
                triggerCharacters: [".", ":"],
            },
            signatureHelpProvider: {
                triggerCharacters: ["(", ")", ","],
                retriggerCharacters: ["="],
            },
            hoverProvider: true,
            documentSymbolProvider: true,
            workspaceSymbolProvider: { "resolveProvider": true },
            definitionProvider: true,
            implementationProvider: true,
            referencesProvider: true,
            documentHighlightProvider: true,
            inlayHintProvider: true,
            inlineValueProvider: true,
            renameProvider: {
                prepareProvider: true
            },
            codeLensProvider: {
                resolveProvider: false
            },
            executeCommandProvider: {
                commands: ["angelscript.openAssets", "angelscript.createBlueprint", "angelscript.editAsset"],
            },
            codeActionProvider: {
                resolveProvider: true,
            },
            semanticTokensProvider: {
                legend: {
                    tokenTypes: scriptsemantics.SemanticTypeList.map(t => "as_"+t),
                    tokenModifiers: [],
                },
                range: false,
                full: {
                    delta: true,
                },
            },
            colorProvider : <DocumentColorRegistrationOptions> {
                documentSelector: null,
            },
            typeHierarchyProvider: true,
        }
    }
});

function DetectUnrealConnectionTimeout()
{
    UnrealTypesTimedOut = true;
}

function DetectUnrealTypeListTimeout()
{
    typedb.FinishTypesFromUnreal();

    let scriptSettings = scriptfiles.GetScriptSettings()
    typedb.AddPrimitiveTypes(scriptSettings.floatIsFloat64);

    // Make sure no modules are resolved anymore
    ReResolveAllModules();
}

function TickQueues()
{
    IsServicingQueues = true;

    // let startTime = performance.now();

    if (LoadQueueIndex < LoadQueue.length)
    {
        for (let n = 0; n < 200 && LoadQueueIndex < LoadQueue.length; ++n, ++LoadQueueIndex)
        {
            if (!LoadQueue[LoadQueueIndex].loaded)
                scriptfiles.UpdateModuleFromDisk(LoadQueue[LoadQueueIndex]);
            if (ParseAllScripts)
                ParseQueue.push(LoadQueue[LoadQueueIndex]);
        }
    }
    else if (LoadQueue.length != 0)
    {
        LoadQueue = [];
        LoadQueueIndex = 0;
        // On demand: the files opened or needed so far still go through post-process and resolve, which the
        // Unreal types arriving during the load could not start.
        if (!ParseAllScripts)
            ParseQueue.push(...scriptfiles.GetAllParsedModules().filter(module => module.isOpened));
        if (ParseQueue.length == 0)
            scriptfiles.SetInitialParseDone();
    }
    else if (ParseQueueIndex < ParseQueue.length)
    {
        for (let n = 0; n < 10 && ParseQueueIndex < ParseQueue.length; ++n, ++ParseQueueIndex)
        {
            if (!ParseQueue[ParseQueueIndex].parsed)
                scriptfiles.ParseModule(ParseQueue[ParseQueueIndex]);
            PostProcessTypesQueue.push(ParseQueue[ParseQueueIndex]);
        }
    }
    else if (ParseQueue.length != 0)
    {
        ParseQueue = [];
        ParseQueueIndex = 0;
        scriptfiles.SetInitialParseDone();
    }
    else if (PostProcessTypesQueueIndex < PostProcessTypesQueue.length)
    {
        if (CanResolveModules())
        {
            for (let n = 0; n < 50 && PostProcessTypesQueueIndex < PostProcessTypesQueue.length; ++n, ++PostProcessTypesQueueIndex)
            {
                if (!PostProcessTypesQueue[PostProcessTypesQueueIndex].typesPostProcessed)
                    scriptfiles.PostProcessModuleTypes(PostProcessTypesQueue[PostProcessTypesQueueIndex]);
                ResolveQueue.push(PostProcessTypesQueue[PostProcessTypesQueueIndex]);
            }
        }
    }
    else if (PostProcessTypesQueue.length != 0)
    {
        PostProcessTypesQueue = [];
        PostProcessTypesQueueIndex = 0;
    }
    else if (ResolveQueueIndex < ResolveQueue.length)
    {
        if (CanResolveModules())
        {
            for (let n = 0; n < 20 && ResolveQueueIndex < ResolveQueue.length; ++n, ++ResolveQueueIndex)
            {
                if (!ResolveQueue[ResolveQueueIndex].resolved)
                {
                    scriptfiles.ResolveModule(ResolveQueue[ResolveQueueIndex]);
                    scriptdiagnostics.UpdateScriptModuleDiagnostics(ResolveQueue[ResolveQueueIndex], true);
                }
            }
        }
    }
    else if (ResolveQueue.length != 0)
    {
        ResolveQueue = [];
        ResolveQueueIndex = 0;
    }

    // let endTime = performance.now();
    // if (endTime - startTime > 40.0)
    // {
    //     let type = "";
    //     if (LoadQueue.length != 0)
    //         type = "Load";
    //     else if (ParseQueue.length != 0)
    //         type = "Parse";
    //     else if (PostProcessTypesQueue.length != 0)
    //         type = "PostProcess";
    //     else if (ResolveQueue.length != 0)
    //         type = "Resolve";

    //     console.log("Servicing queues took "+(endTime - startTime)+" ms for "+type);
    // }

    if (LoadQueue.length != 0 || ParseQueue.length != 0 || PostProcessTypesQueue.length != 0 || ResolveQueue.length != 0)
    {
        setTimeout(TickQueues, 1);
    }
    else
    {
        IsServicingQueues = false;
        // console.log("Finished servicing queues");
    }
}

function DirtyAllDiagnostics()
{
    if (IsServicingQueues)
        return;

    // Update diagnostics on all modules (on demand: the open ones)
    let moduleIndex = 0;
    let moduleList = scriptfiles.GetAllLoadedModules();
    if (!ParseAllScripts)
        moduleList = moduleList.filter(module => module.isOpened);
    let timerHandle = setInterval(UpdateDiagnostics, 1);

    function UpdateDiagnostics()
    {
        for (let i = 0; i < 20; ++i)
        {
            if (moduleIndex >= moduleList.length)
            {
                clearInterval(timerHandle);
                return;
            }

            let module = moduleList[moduleIndex];
            if (module && module.resolved)
                scriptdiagnostics.UpdateScriptModuleDiagnostics(module);
            moduleIndex += 1;
        }
    }
}

function ReResolveAllModules()
{
    if (IsServicingQueues)
        return;

    scriptfiles.ClearAllResolvedModules();

    // Update diagnostics on all modules (on demand: re-resolve the open ones, the others when a search needs them)
    let moduleIndex = 0;
    let moduleList = scriptfiles.GetAllLoadedModules();
    if (!ParseAllScripts)
        moduleList = moduleList.filter(module => module.isOpened);
    let timerHandle = setInterval(ReResolveModules, 1);

    function ReResolveModules()
    {
        for (let i = 0; i < 20; ++i)
        {
            if (moduleIndex >= moduleList.length)
            {
                clearInterval(timerHandle);
                return;
            }

            let module = moduleList[moduleIndex];
            if (module && !module.resolved)
            {
                scriptfiles.ResolveModule(module);
                scriptdiagnostics.UpdateScriptModuleDiagnostics(module);
            }
            moduleIndex += 1;
        }
    }
}

function CanResolveModules()
{
    return typedb.HasTypesFromUnreal() && LoadQueue.length == 0;
}

function IsInitialParseDone()
{
    return CanResolveModules() && ParseQueue.length == 0 && LoadQueue.length == 0;
}

scriptdiagnostics.OnDiagnosticsChanged( function (uri : string, diagnostics : Array<Diagnostic>){
    connection.sendDiagnostics({ "uri": uri, "diagnostics": diagnostics });
});

connection.onDidChangeWatchedFiles((_change) => {
    for(let change of _change.changes)
    {
        if (IsSkippedScriptPath(getPathName(change.uri)))
            continue;
        let module = scriptfiles.GetOrCreateModule(getModuleName(change.uri), getPathName(change.uri), change.uri);
        if (module)
        {
            let wasParsed = module.parsed;
            if (!module.isOpened)
                scriptfiles.UpdateModuleFromDisk(module);
            if (!ParseAllScripts && !wasParsed && !module.isOpened)
                continue;
            scriptfiles.ParseModule(module);

            if (CanResolveModules() && ParseQueue.length == 0 && LoadQueue.length == 0)
            {
                scriptfiles.PostProcessModuleTypes(module);
                scriptfiles.ResolveModule(module);

                let alwaysSendDiagnostics = false;
                if (change.type == FileChangeType.Deleted)
                    alwaysSendDiagnostics = true;
                if (change.type == FileChangeType.Created)
                    alwaysSendDiagnostics = true;

                scriptdiagnostics.UpdateScriptModuleDiagnostics(module, false, alwaysSendDiagnostics);
            }
        }
    }
});

function GetAndParseModule(uri : string) : scriptfiles.ASModule
{
    let asmodule = scriptfiles.GetModuleByUri(uri);
    if (!asmodule)
        return null;

    scriptfiles.LoadAndParseModule(asmodule);
    if (CanResolveModules())
    {
        scriptfiles.PostProcessModuleTypes(asmodule);
        scriptfiles.ResolveModule(asmodule);
    }
    return asmodule;
}

connection.onCompletion((_textDocumentPosition: TextDocumentPositionParams): CompletionItem[] => {
    let asmodule = GetAndParseModule(_textDocumentPosition.textDocument.uri);
    if (!asmodule)
        return null;
    // let startTime = performance.now();
    let completions = parsedcompletion.Complete(asmodule, _textDocumentPosition.position);
    // let endTime = performance.now();
    // console.log("Generating completion took "+(endTime - startTime)+" ms");
    return completions;
});

connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
    let resolvedItem = parsedcompletion.Resolve(item);
    if (resolvedItem)
        return resolvedItem;
    else
        return item;
});

connection.onSignatureHelp((_textDocumentPosition: TextDocumentPositionParams): SignatureHelp => {
    let asmodule = GetAndParseModule(_textDocumentPosition.textDocument.uri);
    if (!asmodule)
        return null;
    let help = parsedcompletion.Signature(asmodule, _textDocumentPosition.position);
    return help;
});

connection.onDefinition((_textDocumentPosition: TextDocumentPositionParams): Definition | null => {
    let asmodule = GetAndParseModule(_textDocumentPosition.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;
    let definitions = scriptsymbols.GetDefinition(asmodule, _textDocumentPosition.position);
    if (definitions && definitions.length == 1)
        return definitions[0];
    return definitions;
});

connection.onImplementation((_textDocumentPosition: TextDocumentPositionParams): Definition | null => {
    let asmodule = GetAndParseModule(_textDocumentPosition.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;
    let definitions = scriptsymbols.GetDefinition(asmodule, _textDocumentPosition.position);
    if (definitions && definitions.length != 0)
    {
        if (definitions.length == 1)
            return definitions[0];
        return definitions;
    }

    let cppSymbol = scriptsymbols.GetCppSymbol(asmodule, _textDocumentPosition.position);
    if (cppSymbol)
    {
        // the unreal editor with the type and symbol we've resolved that we want.
        if (unreal)
            unreal.write(buildGoTo(cppSymbol[0], cppSymbol[1]));
    }

    return null;
});

connection.onHover((_textDocumentPosition: TextDocumentPositionParams): Hover => {
    let asmodule = GetAndParseModule(_textDocumentPosition.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;
    return scriptsymbols.GetHover(asmodule, _textDocumentPosition.position);
});

connection.onDocumentSymbol((_params : DocumentSymbolParams) : DocumentSymbol[] => {
    let asmodule = GetAndParseModule(_params.textDocument.uri);
    if (!asmodule)
        return null;
    return scriptsymbols.DocumentSymbols(asmodule);
});

connection.onWorkspaceSymbol((_params : WorkspaceSymbolParams) : WorkspaceSymbol[] => {
    if (!ParseAllScripts)
    {
        scriptfiles.ParseModulesMatchingQuery(_params.query);
        ScheduleUnparse();
    }
    return scriptsymbols.WorkspaceSymbols(_params.query);
});

connection.onWorkspaceSymbolResolve((symbol : WorkspaceSymbol) : WorkspaceSymbol => {
    // On demand: the file declaring it may have been unparsed since the query
    if (!ParseAllScripts)
    {
        let name = Array.isArray(symbol.data) ? symbol.data[0] : symbol.data;
        if (typeof name === "string")
            scriptfiles.ParseModulesDeclaring(name);
        ScheduleUnparse();
    }
    return scriptsymbols.ResolveWorkspaceSymbol(symbol);
});

connection.onReferences(function (params : ReferenceParams) : Location[] | Thenable<Location[]>
{
    if (!CanResolveModules())
        return null;
    if (LoadQueue.length != 0)
        return null;

    let generator = scriptreferences.FindReferences(params.textDocument.uri, params.position);
    return RunSearch(generator, (references) => references);
});

connection.onPrepareRename(function (params : PrepareRenameParams) : Range | ResponseError<void>
{
    if (!CanResolveModules())
        return null;
    if (LoadQueue.length != 0)
        return null;

    let result : Range | ResponseError<void> = null;
    if (!CanResolveModules())
        result = new ResponseError<void>(0, "Please wait for all script parsing to finish...");
    else
        result = scriptreferences.PrepareRename(params.textDocument.uri, params.position);

    return result;
});

connection.onRenameRequest(function (params : RenameParams) : WorkspaceEdit | Thenable<WorkspaceEdit>
{
    if (!CanResolveModules())
        return null;
    if (LoadQueue.length != 0)
        return null;

    let generator = scriptreferences.PerformRename(params.textDocument.uri, params.position, params.newName);
    return RunSearch(generator, (edits) => {
        let workspaceEdit : WorkspaceEdit = {};
        workspaceEdit.changes = {};
        for (let [uri, fileEdits] of edits)
            workspaceEdit.changes[uri] = fileEdits;
        return workspaceEdit;
    });
});

connection.onDocumentHighlight(function (params : DocumentHighlightParams) : Array<DocumentHighlight>
{
    if (!CanResolveModules())
        return null
    return scriptoccurances.HighlightOccurances(params.textDocument.uri, params.position);
})

connection.onCodeLens(function (params : CodeLensParams) : CodeLens[]
{
    if (!CanResolveModules())
        return null;
    let asmodule = scriptfiles.GetModuleByUri(params.textDocument.uri);
    if (!asmodule)
        return null;

    scriptfiles.LoadAndParseModule(asmodule);
    scriptfiles.PostProcessModuleTypes(asmodule);
    scriptfiles.ResolveModule(asmodule);
    return scriptlenses.ComputeCodeLenses(asmodule);
})

connection.onCodeLensResolve(function (lens : CodeLens) : CodeLens{
    return lens;
});

connection.onExecuteCommand(function (params : ExecuteCommandParams)
{
    if (params.command == "angelscript.openAssets")
    {
        if (params.arguments && params.arguments[0])
        {
            let argList = params.arguments as Array<any>;
            let className = argList[0];

            let references = assets.GetAssetsImplementing(argList[0]);
            if (!references || references.length == 0)
                return;

            if (unreal)
                unreal.write(buildOpenAssets(references, className));
            else
                connection.window.showErrorMessage("Cannot open asset: not connected to unreal editor.");
        }
    }
    else if (params.command == "angelscript.editAsset")
    {
        if (params.arguments && params.arguments[0])
        {
            let assetPath = params.arguments[0] as string;
            if (unreal)
                unreal.write(buildOpenAssets([assetPath], ""));
            else
                connection.window.showErrorMessage("Cannot edit asset: not connected to unreal editor.");
        }
    }
    else if (params.command == "angelscript.createBlueprint")
    {
        if (params.arguments && params.arguments[0])
        {
            let className = params.arguments[0] as string;
            if (unreal)
                unreal.write(buildCreateBlueprint(className));
            else
                connection.window.showErrorMessage("Cannot create blueprint: not connected to unreal editor.");
        }
    }
});

connection.onCodeAction(function (params : CodeActionParams) : Array<CodeAction>
{
    let asmodule = GetAndParseModule(params.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;

    return scriptactions.GetCodeActions(asmodule, params.range, params.context.diagnostics);
});

connection.onCodeActionResolve(function (action : CodeAction) : CodeAction
{
    let data = action.data as any;
    if (!data || !data.uri)
        return action;
    let asmodule = GetAndParseModule(data.uri);
    if (!asmodule)
        return action;
    if (!asmodule.resolved)
        return action;

    return scriptactions.ResolveCodeAction(asmodule, action, data);
});

function ReplaceScriptAssetDefinition(assetName : string, assetContent : Array<string>)
{
    // Find the literal asset
    let asset = scriptfiles.ScriptLiteralAssetsByName.get(assetName);
    if (!asset)
        return;

    let outerIndent = scriptactions.GetIndentForStatement(asset.statement);
    let indent = scriptactions.GetIndentForBlock(asset.content_scope);

    let newContent = "\n";
    for (let line of assetContent)
    {
        newContent += indent+line;
        newContent += "\n";
    }
    newContent += outerIndent;

    let edit = <WorkspaceEdit> {};
    edit.changes = {};
    edit.changes[asset.module.displayUri] = [
        TextEdit.replace(
            asset.module.getRange(asset.content_scope.start_offset, asset.content_scope.end_offset),
            newContent)
    ];

    connection.workspace.applyEdit(edit);
    connection.sendNotification("angelscript/wantSave", [asset.module.displayUri]);
}

function TryResolveSymbols(asmodule : scriptfiles.ASModule) : SemanticTokens | null
{
    if (CanResolveModules())
    {
        if (!asmodule)
            return null;
        scriptfiles.LoadAndParseModule(asmodule);
        scriptfiles.PostProcessModuleTypes(asmodule);
        scriptfiles.ResolveModule(asmodule);
        return scriptsemantics.HighlightSymbols(asmodule);
    }
    else
    {
        return null;
    }
}

function WaitForResolveSymbols(params : SemanticTokensParams) : SemanticTokens | Thenable<SemanticTokens>
{
    let asmodule = scriptfiles.GetModuleByUri(params.textDocument.uri);
    let result = TryResolveSymbols(asmodule);
    if (result)
        return result;

    function timerFunc(resolve : any, reject : any, triesLeft : number) {
        let result = TryResolveSymbols(asmodule);
        if (result)
            return resolve(result);
        setTimeout(function() { timerFunc(resolve, reject, triesLeft-1); }, 100);
    }
    let promise = new Promise<SemanticTokens>(function(resolve, reject)
    {
        timerFunc(resolve, reject, 50);
    });
    return promise;
};

connection.languages.semanticTokens.onDelta(function (params : SemanticTokensDeltaParams) : SemanticTokensDelta | Thenable<SemanticTokensDelta> | SemanticTokens | Thenable<SemanticTokens>
{
    if (!CanResolveModules())
        return WaitForResolveSymbols(params);

    let asmodule = scriptfiles.GetModuleByUri(params.textDocument.uri);
    scriptfiles.LoadAndParseModule(asmodule);
    scriptfiles.PostProcessModuleTypes(asmodule);
    scriptfiles.ResolveModule(asmodule);
    let delta = scriptsemantics.HighlightSymbolsDelta(asmodule, params.previousResultId);
    return delta;
});

connection.languages.semanticTokens.on(function(params : SemanticTokensParams) : SemanticTokens | Thenable<SemanticTokens>
{
    return WaitForResolveSymbols(params);
});

function getPathName(uri : string) : string
{
    let pathname = decodeURIComponent(uri.replace("file://", "")).replace(/\//g, "\\");
    if(pathname.startsWith("\\"))
        pathname = pathname.substr(1);

    return pathname;
}

function getFileUri(pathname : string) : string
{
    let uri = pathname.replace(/\\/g, "/");
    if(!uri.startsWith("/"))
        uri = "/" + uri;

    return ("file://" + uri);
}

function getModuleName(uri : string) : string
{
    let modulename = decodeURIComponent(uri);

    // This assumes all relative paths are globally unique. A root matches on a folder boundary only: ".../Playable" is
    // not the root of ".../Playable-yamato/...". Case is ignored, as in module lookups: clients write the drive as
    // C: or c%3A, and the startup scan gets c: from the workspace folder's path.
    let lowerName = modulename.toLowerCase();
    for (let rootUri of RootUris) {
        let prefix = rootUri.endsWith("/") ? rootUri : rootUri + "/";
        if (lowerName.startsWith(prefix.toLowerCase())) {
            modulename = modulename.substring(prefix.length);
            break;
        }
    }
    modulename = modulename.replace(".as", "");
    modulename = modulename.replace(/\//g, ".");

    if (modulename[0] == '.')
        modulename = modulename.substr(1);

    return modulename;
}

connection.onRequest("angelscript/getAPI", (root : string) : any => {
    if (typedb.HasTypesFromUnreal())
        return api_docs.GetAPIList(root);

    function timerFunc(resolve : any, reject : any, triesLeft : number) {
        if (typedb.HasTypesFromUnreal())
            return resolve(api_docs.GetAPIList(root));
        if (triesLeft <= 0)
            return resolve([]);
        setTimeout(function() { timerFunc(resolve, reject, triesLeft-1); }, 100);
    }
    let promise = new Promise<any>(function(resolve, reject)
    {
        timerFunc(resolve, reject, 50);
    });
    return promise;
});

connection.onRequest("angelscript/getAPISearch", (filter : string) : any => {
    if (typedb.HasTypesFromUnreal())
        return api_docs.GetAPISearch(filter);

    function timerFunc(resolve : any, reject : any, triesLeft : number) {
        if (typedb.HasTypesFromUnreal())
            return resolve(api_docs.GetAPISearch(filter));
        if (triesLeft <= 0)
            return resolve([]);
        setTimeout(function() { timerFunc(resolve, reject, triesLeft-1); }, 100);
    }
    let promise = new Promise<any>(function(resolve, reject)
    {
        timerFunc(resolve, reject, 50);
    });
    return promise;
});

connection.onRequest("angelscript/getAPIDetails", (root : any) : any => {
    if (typedb.HasTypesFromUnreal())
        return api_docs.GetAPIDetails(root);

    function timerFunc(resolve : any, reject : any, triesLeft : number) {
        if (typedb.HasTypesFromUnreal())
            return resolve(api_docs.GetAPIDetails(root));
        if (triesLeft <= 0)
            return resolve("");
        setTimeout(function() { timerFunc(resolve, reject, triesLeft-1); }, 100);
    }
    let promise = new Promise<any>(function(resolve, reject)
    {
        timerFunc(resolve, reject, 50);
    });
    return promise;
});

// Get detailed type information for Language Model Tools
connection.onRequest("angelscript/getTypeDetails", (typeName : string) : any => {
    if (!typedb.HasTypesFromUnreal())
        return null;

    let dbtype = typedb.GetTypeByName(typeName);
    if (!dbtype)
        return null;

    // Build a comprehensive type info object
    let properties : any[] = [];
    let methods : any[] = [];

    // Use forEachSymbol to iterate over all symbols in the type
    dbtype.forEachSymbol(function (sym : typedb.DBSymbol)
    {
        if (sym instanceof typedb.DBProperty)
        {
            properties.push({
                name: sym.name,
                typename: sym.typename,
                documentation: sym.documentation || undefined,
            });
        }
        else if (sym instanceof typedb.DBMethod)
        {
            methods.push({
                name: sym.name,
                returnType: sym.returnType,
                args: sym.args?.map((arg : typedb.DBArg) => ({
                    name: arg.name,
                    typename: arg.typename,
                    defaultValue: arg.defaultvalue || undefined,
                })),
                documentation: sym.documentation || undefined,
                isEvent: sym.isBlueprintEvent || false,
                isConstructor: sym.isConstructor || false,
            });
        }
    });

    return {
        name: dbtype.name,
        supertype: dbtype.supertype || null,
        isStruct: dbtype.isStruct || false,
        isEnum: dbtype.isEnum || false,
        documentation: dbtype.documentation || null,
        properties: properties,
        methods: methods,
    };
});

// Get type hierarchy for Language Model Tools
connection.onRequest("angelscript/getTypeHierarchy", (params : { typeName : string, direction : string }) : any => {
    if (!typedb.HasTypesFromUnreal())
        return null;

    let dbtype = typedb.GetTypeByName(params.typeName);
    if (!dbtype)
        return null;

    let result : any = { typeName: params.typeName };
    let direction = params.direction || 'both';

    if (direction !== 'children')
    {
        // Get parent chain
        result.parents = [];
        let current = dbtype;
        while (current && current.supertype)
        {
            result.parents.push(current.supertype);
            current = typedb.GetTypeByName(current.supertype);
        }
    }

    if (direction !== 'parents')
    {
        // Get direct children
        result.children = [];
        for (let [_, checkType] of typedb.GetAllTypesById())
        {
            if (checkType.supertype === dbtype.name)
            {
                result.children.push(checkType.name);
            }
        }
    }

    return result;
});

connection.languages.inlineValue.on(function (params : InlineValueParams) : Array<InlineValue> {
    let asmodule = GetAndParseModule(params.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;
    return inlinevalues.ProvideInlineValues(asmodule, params.context.stoppedLocation.start);
});

function TriggerThrottledModuleParse(asmodule : scriptfiles.ASModule)
{
    if (!asmodule.parseDelay)
    {
        // We don't parse because of didChange more than ten times per second,
        // so we don't end up with a giant backlog of parses.
        scriptfiles.LoadAndParseModule(asmodule);
        if (CanResolveModules() && ParseQueue.length == 0 && LoadQueue.length == 0)
        {
            scriptfiles.PostProcessModuleTypes(asmodule);
            scriptfiles.ResolveModule(asmodule);
            scriptdiagnostics.UpdateScriptModuleDiagnostics(asmodule);
        }

        asmodule.parseDelay = setTimeout(function() {
            asmodule.parseDelay = null;

            if (asmodule.parseAfterDelay)
            {
                asmodule.parseAfterDelay = false;
                TriggerThrottledModuleParse(asmodule);
            }
        }, 100);
    }
    else
    {
        asmodule.parseAfterDelay = true;
    }
}

connection.onDidChangeTextDocument((params) => {
    // The content of a text document did change in VSCode.
    // params.uri uniquely identifies the document.
    // params.contentChanges describe the content changes to the document.
    if (params.contentChanges.length == 0)
        return;

    let uri = params.textDocument.uri;
    let modulename = getModuleName(uri);

    let asmodule = scriptfiles.GetOrCreateModule(modulename, getPathName(uri), uri);
    if (!asmodule.loaded)
        scriptfiles.UpdateModuleFromDisk(asmodule);
    scriptfiles.UpdateModuleFromContentChanges(asmodule, params.contentChanges);
    TriggerThrottledModuleParse(asmodule);

    if (asmodule.lastEditStart != -1 && parsedcompletion.GetCompletionSettings().correctFloatLiteralsWhenExpectingDoublePrecision)
    {
        let floatPromise = parsedcompletion.HandleFloatLiteralHelper(asmodule);
        if (floatPromise)
        {
            floatPromise.then(
                function (edit : WorkspaceEdit)
                {
                    if (edit)
                        connection.workspace.applyEdit(edit);
                });
        }
    }
});

connection.onDidOpenTextDocument(function (params : DidOpenTextDocumentParams)
{
    let uri = params.textDocument.uri;
    let modulename = getModuleName(uri);

    let asmodule = scriptfiles.GetOrCreateModule(modulename, getPathName(uri), uri);
    asmodule.isOpened = true;
    scriptfiles.UpdateModuleFromContent(asmodule, params.textDocument.text);
    scriptfiles.LoadAndParseModule(asmodule);
    if (CanResolveModules() && ParseQueue.length == 0 && LoadQueue.length == 0)
    {
        scriptfiles.PostProcessModuleTypes(asmodule);
        scriptfiles.ResolveModule(asmodule);
        scriptdiagnostics.UpdateScriptModuleDiagnostics(asmodule);
    }
});

connection.onDidCloseTextDocument(function (params : DidCloseTextDocumentParams)
{
    let asmodule = scriptfiles.GetModuleByUri(params.textDocument.uri);
    if (asmodule)
        asmodule.isOpened = false;
    ScheduleUnparse();
});

connection.onDidChangeConfiguration(function (change : DidChangeConfigurationParams)
{
    let settingsObject = change.settings as any;
    settings = settingsObject.UnrealAngelscript;
    if (!settings)
        return;

    if (settings.scriptIgnorePatterns)
        ScriptIgnorePatterns = settings.scriptIgnorePatterns;

    let diagnosticSettings = scriptdiagnostics.GetDiagnosticSettings();
    let dirtyDiagnostics = false;

    if (diagnosticSettings.namingConventionDiagnostics != settings.diagnosticsForUnrealNamingConvention)
    {
        diagnosticSettings.namingConventionDiagnostics = settings.diagnosticsForUnrealNamingConvention;
        dirtyDiagnostics = true;
    }

    if (diagnosticSettings.markUnreadVariablesAsUnused != settings.markUnreadVariablesAsUnused)
    {
        diagnosticSettings.markUnreadVariablesAsUnused = settings.markUnreadVariablesAsUnused;
        dirtyDiagnostics = true;
    }

    if (dirtyDiagnostics)
        DirtyAllDiagnostics();

    if (port != settings.unrealConnectionPort)
    {
        port = settings.unrealConnectionPort;

        // If the port has changed, reconnect
        connect_unreal();
    }

    let completionSettings = parsedcompletion.GetCompletionSettings();
    completionSettings.mathCompletionShortcuts = settings.mathCompletionShortcuts;
    completionSettings.dependencyRestrictions = settings.completion.dependencyRestrictions;
    completionSettings.correctFloatLiteralsWhenExpectingDoublePrecision = settings.correctFloatLiteralsWhenExpectingDoublePrecision;
    parsedcompletion.RefreshDependencyRestrictions();

    let inlayHintSettings = inlayhints.GetInlayHintSettings();
    inlayHintSettings.inlayHintsEnabled = settings.inlayHints.inlayHintsEnabled;
    inlayHintSettings.parameterHintsForConstants = settings.inlayHints.parameterHintsForConstants;
    inlayHintSettings.parameterHintsForComplexExpressions = settings.inlayHints.parameterHintsForComplexExpressions;
    inlayHintSettings.parameterReferenceHints = settings.inlayHints.parameterReferenceHints;
    inlayHintSettings.parameterHintsForSingleParameterFunctions = settings.inlayHints.parameterHintsForSingleParameterFunctions;
    inlayHintSettings.typeHintsForAutos = settings.inlayHints.typeHintsForAutos;
    inlayHintSettings.typeHintsIgnoredTypes = new Set<string>(settings.inlayHints.typeHintsForAutoIgnoredTypes as Array<string>);
    inlayHintSettings.parameterHintsIgnoredParameterNames = new Set<string>(settings.inlayHints.parameterHintsIgnoredParameterNames as Array<string>);
    inlayHintSettings.parameterHintsIgnoredFunctionNames = new Set<string>(settings.inlayHints.parameterHintsIgnoredFunctionNames as Array<string>);

    let inlineValueSettings = inlinevalues.GetInlineValueSettings();
    inlineValueSettings.showInlineValueForFunctionThisObject = settings.inlineValues.showInlineValueForFunctionThisObject;
    inlineValueSettings.showInlineValueForLocalVariables = settings.inlineValues.showInlineValueForLocalVariables;
    inlineValueSettings.showInlineValueForParameters = settings.inlineValues.showInlineValueForParameters;
    inlineValueSettings.showInlineValueForMemberAssignment = settings.inlineValues.showInlineValueForMemberAssignment;

    let codeLensSettings = scriptlenses.GetCodeLensSettings();
    codeLensSettings.showCreateBlueprintClasses = settings.codeLenses.showCreateBlueprintClasses;

    let projectCodeGenerationSettings = generatedcode.GetProjectCodeGenerationSettings();
    projectCodeGenerationSettings.enable = settings.projectCodeGeneration.enable;
    projectCodeGenerationSettings.generators = settings.projectCodeGeneration.generators;
});

function TryResolveInlayHints(asmodule : scriptfiles.ASModule, range : Range) : Array<InlayHint> | null
{
    if (CanResolveModules())
    {
        if (!asmodule)
            return null;
        scriptfiles.LoadAndParseModule(asmodule);
        scriptfiles.PostProcessModuleTypes(asmodule);
        scriptfiles.ResolveModule(asmodule);
        return inlayhints.GetInlayHintsForRange(asmodule, range);
    }
    else
    {
        return null;
    }
}

function WaitForInlayHints(uri : string, range : Range) : Array<InlayHint> | Thenable<Array<InlayHint>>
{
    let asmodule = scriptfiles.GetModuleByUri(uri);
    let result = TryResolveInlayHints(asmodule, range);
    if (result)
        return result;

    function timerFunc(resolve : any, reject : any, triesLeft : number) {
        let result = TryResolveInlayHints(asmodule, range);
        if (result)
            return resolve(result);
        setTimeout(function() { timerFunc(resolve, reject, triesLeft-1); }, 100);
    }
    let promise = new Promise<Array<InlayHint>>(function(resolve, reject)
    {
        timerFunc(resolve, reject, 50);
    });
    return promise;
};

connection.languages.inlayHint.on(function (params : InlayHintParams) : Array<InlayHint> | Thenable<Array<InlayHint>>
{
    let uri : string = params.textDocument.uri;
    return WaitForInlayHints(uri, params.range);
});

connection.onDocumentColor(function (params : DocumentColorParams) : ColorInformation[]
{
    let asmodule = GetAndParseModule(params.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;

    return colorpicker.ProvideDocumentColors(asmodule);
});

connection.onColorPresentation(function(params : ColorPresentationParams) : ColorPresentation[]
{
    let asmodule = GetAndParseModule(params.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;

    return colorpicker.ProvideColorPresentations(asmodule, params.range, params.color);
});

connection.languages.typeHierarchy.onPrepare(function (params : TypeHierarchyPrepareParams) : TypeHierarchyItem[]
{
    let asmodule = GetAndParseModule(params.textDocument.uri);
    if (!asmodule)
        return null;
    if (!asmodule.resolved)
        return null;

    return typehierarchy.PrepareTypeHierarchy(asmodule, params.position);
});

connection.languages.typeHierarchy.onSupertypes(function (params : TypeHierarchySupertypesParams) : TypeHierarchyItem[]
{
    return typehierarchy.GetTypeHierarchySupertypes(params.item);
});

connection.languages.typeHierarchy.onSubtypes(function (params : TypeHierarchySubtypesParams) : TypeHierarchyItem[]
{
    return typehierarchy.GetTypeHierarchySubtypes(params.item);
});

// Listen on the connection
connection.listen();
