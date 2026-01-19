"use strict";

import * as vscode from "vscode";
import { LanguageClient, RequestType } from "vscode-languageclient/node";

// Request types for language server communication
const GetAPISearchRequest = new RequestType<string, any[], void>(
  "angelscript/getAPISearch",
);
const GetAPIDetailsRequest = new RequestType<any, string, void>(
  "angelscript/getAPIDetails",
);
const GetTypeDetailsRequest = new RequestType<string, any, void>(
  "angelscript/getTypeDetails",
);
const GetTypeHierarchyRequest = new RequestType<
  { typeName: string; direction: string },
  any,
  void
>("angelscript/getTypeHierarchy");
const WorkspaceSymbolsRequest = new RequestType<string, any[], void>(
  "workspace/symbol",
);

// Input types for tools
interface SearchAPIInput {
  query: string;
}

interface GetTypeInfoInput {
  typeName: string;
}

interface FindSymbolsInput {
  query: string;
}

interface GetTypeHierarchyInput {
  typeName: string;
  direction?: "parents" | "children" | "both";
}

interface GetDiagnosticsInput {
  filePath: string;
}

/**
 * Register all Language Model Tools for AI assistant integration
 */
export function registerLanguageModelTools(
  context: vscode.ExtensionContext,
  client: LanguageClient,
): void {
  console.log("Registering AngelScript Language Model Tools...");

  // Tool 1: Search API
  context.subscriptions.push(
    vscode.lm.registerTool("angelscript-searchAPI", new SearchAPITool(client)),
  );

  // Tool 2: Get Type Info
  context.subscriptions.push(
    vscode.lm.registerTool(
      "angelscript-getTypeInfo",
      new GetTypeInfoTool(client),
    ),
  );

  // Tool 3: Find Workspace Symbols
  context.subscriptions.push(
    vscode.lm.registerTool(
      "angelscript-findSymbols",
      new FindSymbolsTool(client),
    ),
  );

  // Tool 4: Get Type Hierarchy
  context.subscriptions.push(
    vscode.lm.registerTool(
      "angelscript-getTypeHierarchy",
      new GetTypeHierarchyTool(client),
    ),
  );

  // Tool 5: Get Diagnostics
  context.subscriptions.push(
    vscode.lm.registerTool(
      "angelscript-getDiagnostics",
      new GetDiagnosticsTool(),
    ),
  );

  console.log("AngelScript Language Model Tools registered successfully");
}

/**
 * Tool: Search the AngelScript/Unreal API
 */
class SearchAPITool implements vscode.LanguageModelTool<SearchAPIInput> {
  constructor(private client: LanguageClient) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<SearchAPIInput>,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    try {
      const results = await this.client.sendRequest(
        GetAPISearchRequest,
        options.input.query,
      );

      if (!results || results.length === 0) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `No API symbols found matching "${options.input.query}"`,
          ),
        ]);
      }

      // Format results for LLM consumption
      const formatted = results.slice(0, 50).map((item: any) => ({
        name: item.label,
        type: item.type,
        id: item.id,
      }));

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(JSON.stringify(formatted, null, 2)),
      ]);
    } catch (error) {
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(`Error searching API: ${error}`),
      ]);
    }
  }
}

/**
 * Tool: Get detailed type information
 */
class GetTypeInfoTool implements vscode.LanguageModelTool<GetTypeInfoInput> {
  constructor(private client: LanguageClient) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<GetTypeInfoInput>,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    try {
      // First try to get detailed type info
      const typeDetails = await this.client.sendRequest(
        GetTypeDetailsRequest,
        options.input.typeName,
      );

      if (typeDetails) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            JSON.stringify(typeDetails, null, 2),
          ),
        ]);
      }

      // Fallback to API details if available
      const apiDetails = await this.client.sendRequest(GetAPIDetailsRequest, {
        type: "type",
        name: options.input.typeName,
      });

      if (apiDetails) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(apiDetails),
        ]);
      }

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(
          `Type "${options.input.typeName}" not found. Make sure the type name is correct (e.g., AActor, FVector, UActorComponent).`,
        ),
      ]);
    } catch (error) {
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(`Error getting type info: ${error}`),
      ]);
    }
  }
}

/**
 * Tool: Find workspace symbols
 */
class FindSymbolsTool implements vscode.LanguageModelTool<FindSymbolsInput> {
  constructor(private client: LanguageClient) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<FindSymbolsInput>,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    try {
      // Use VS Code's built-in workspace symbol provider
      const symbols = await vscode.commands.executeCommand<
        vscode.SymbolInformation[]
      >("vscode.executeWorkspaceSymbolProvider", options.input.query);

      if (!symbols || symbols.length === 0) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `No workspace symbols found matching "${options.input.query}"`,
          ),
        ]);
      }

      // Format and limit results
      const formatted = symbols.slice(0, 30).map((sym) => ({
        name: sym.name,
        kind: vscode.SymbolKind[sym.kind],
        containerName: sym.containerName || undefined,
        location: {
          file: sym.location.uri.fsPath,
          line: sym.location.range.start.line + 1,
        },
      }));

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(JSON.stringify(formatted, null, 2)),
      ]);
    } catch (error) {
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(`Error finding symbols: ${error}`),
      ]);
    }
  }
}

/**
 * Tool: Get type hierarchy (parents and children)
 */
class GetTypeHierarchyTool implements vscode.LanguageModelTool<GetTypeHierarchyInput> {
  constructor(private client: LanguageClient) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<GetTypeHierarchyInput>,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    try {
      const direction = options.input.direction || "both";

      const result = await this.client.sendRequest(GetTypeHierarchyRequest, {
        typeName: options.input.typeName,
        direction: direction,
      });

      if (!result) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `Type "${options.input.typeName}" not found or has no hierarchy information.`,
          ),
        ]);
      }

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(JSON.stringify(result, null, 2)),
      ]);
    } catch (error) {
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(
          `Error getting type hierarchy: ${error}`,
        ),
      ]);
    }
  }
}

/**
 * Tool: Get diagnostics for a file
 */
class GetDiagnosticsTool implements vscode.LanguageModelTool<GetDiagnosticsInput> {
  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<GetDiagnosticsInput>,
    _token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    try {
      let targetUri: vscode.Uri;

      if (options.input.filePath === "current") {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor) {
          return new vscode.LanguageModelToolResult([
            new vscode.LanguageModelTextPart(
              "No active editor. Please open a file first or provide an absolute path.",
            ),
          ]);
        }
        targetUri = activeEditor.document.uri;
      } else {
        targetUri = vscode.Uri.file(options.input.filePath);
      }

      // Get diagnostics from VS Code's diagnostic collection
      const diagnostics = vscode.languages.getDiagnostics(targetUri);

      if (diagnostics.length === 0) {
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(
            `No diagnostics (errors/warnings) found for ${targetUri.fsPath}`,
          ),
        ]);
      }

      const formatted = diagnostics.map((diag) => ({
        severity: vscode.DiagnosticSeverity[diag.severity],
        message: diag.message,
        line: diag.range.start.line + 1,
        column: diag.range.start.character + 1,
        source: diag.source || "unknown",
      }));

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(
          JSON.stringify(
            {
              file: targetUri.fsPath,
              count: diagnostics.length,
              diagnostics: formatted,
            },
            null,
            2,
          ),
        ),
      ]);
    } catch (error) {
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(`Error getting diagnostics: ${error}`),
      ]);
    }
  }
}
