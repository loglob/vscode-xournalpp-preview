import { CancellationToken, CustomDocument, CustomDocumentOpenContext,
		CustomReadonlyEditorProvider, ExtensionContext, FileType, Uri,
		WebviewPanel, window, workspace } from 'vscode';
import * as path from "path";
import * as cp from "child_process"
import * as fs from 'fs/promises';
import * as zlib from 'zlib';
import { Tokenizer } from 'htmlparser2';
import { decodeXML, escapeUTF8 } from 'entities';

/** Rewrites background file references so that they keep working once the document is copied elsewhere.
	xournalpp resolves relative filenames of the `absolute` domain against the document's directory,
	and those of the `attach` domain as `<document>.<filename>`. */
function pinBackgrounds(xml : string, docPath : string) : string
{
	/** The source ranges to splice, in no particular order */
	var edits : { from : number, to : number, text : string }[] = [];

	/** The start tag being tokenized */
	var tag = "";
	/** Its attributes so far, as source ranges of the raw (still escaped) values */
	var attrs : { [name : string] : { from : number, to : number } } = {};
	var attr = "";
	var value : { from : number, to : number }|null = null;

	function pin() : void
	{
		if(tag !== "background" || !("domain" in attrs) || !("filename" in attrs))
			return;

		const domain = xml.slice(attrs.domain.from, attrs.domain.to);
		const file = decodeXML(xml.slice(attrs.filename.from, attrs.filename.to));
		var pinned;

		if(domain === "attach")
			pinned = docPath + "." + file;
		else if(domain === "absolute" && !path.isAbsolute(file))
			pinned = path.resolve(path.dirname(docPath), file);
		else
		// nothing to do for absolute paths and page clones
			return;

		edits.push(
			{ from: attrs.domain.from, to: attrs.domain.to, text: "absolute" },
			// escapeUTF8() escapes exactly the predefined entities, leaving the path's own encoding alone
			{ from: attrs.filename.from, to: attrs.filename.to, text: escapeUTF8(pinned) });
	}

	const tokenizer = new Tokenizer({ xmlMode: true, decodeEntities: false }, {
		onopentagname(from, to) { tag = xml.slice(from, to); attrs = {}; },
		onattribname(from, to) { attr = xml.slice(from, to); value = null; },
		// a value may be reported in several pieces
		onattribdata(from, to) { value = { from: value === null ? from : value.from, to: to }; },
		onattribend() { if(value !== null) attrs[attr] = value; },
		onopentagend() { pin(); },
		onselfclosingtag() { pin(); },

		// not markup that can carry a background, but the interface demands all of them
		onattribentity() {}, oncdata() {}, onclosetag() {}, oncomment() {}, ondeclaration() {},
		onend() {}, onprocessinginstruction() {}, ontext() {}, ontextentity() {}
	});

	tokenizer.write(xml);
	tokenizer.end();

	// spliced back to front so that the pending offsets stay valid
	return edits
		.sort((a,b) => b.from - a.from)
		.reduce((doc, e) => doc.slice(0, e.from) + e.text + doc.slice(e.to), xml);
}

class XoppDocument implements CustomDocument
{
	public readonly uri: Uri;
	public readonly pageDir : string|null;

	dispose(): void
	{
		if(this.pageDir !== null)
			fs.rm(this.pageDir, { recursive: true })
	}

	constructor(uri : Uri, pageDir : string|null)
	{
		this.uri = uri;
		this.pageDir = pageDir;
	}
}

export class XoppEditorProvider implements CustomReadonlyEditorProvider<XoppDocument>
{
	readonly context : ExtensionContext;

	public constructor(ctx : ExtensionContext)
	{
		this.context = ctx;
	}

	async openCustomDocument(uri: Uri, openContext: CustomDocumentOpenContext,
		_token: CancellationToken): Promise<XoppDocument>
	{
		const stat = await workspace.fs.stat(uri)

		if(stat.type != FileType.File || stat.size == 0)
		// uri is empty
			return new XoppDocument(uri, null);

		const cacheDir = path.join(this.context.extensionPath, "cache");
		await fs.mkdir(cacheDir, { recursive: true });
		const pageLoc = await fs.mkdtemp(cacheDir + path.sep);

		// where the document actually lives, which is what background references are relative to
		const docPath = uri.fsPath;

		if(typeof openContext.backupId === "string")
			uri = Uri.parse(openContext.backupId);

		var tmpFile = false;

		var file;
		if(uri.scheme !== "file")
		{
			tmpFile = true;
			file = path.join(pageLoc, "temp" + path.extname(uri.path));

			const raw = Buffer.from(await workspace.fs.readFile(uri));
			const gzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
			const doc = Buffer.from(pinBackgrounds((gzipped ? zlib.gunzipSync(raw) : raw).toString("utf8"), docPath));

			await fs.writeFile(file, gzipped ? zlib.gzipSync(doc) : doc);
		}
		else
			file = uri.fsPath;

		// no nice promise wrappers??
		var proc = cp.spawnSync("xournalpp", [ file, "-i", pageLoc + "/page.png" ]);

		if(proc.status != 0)
			throw new Error(`Invoking xournalpp on '${file}' failed with code ${proc.status}: ${proc.stderr.toString()}`);

		if(tmpFile)
			await fs.rm(file);

		return new XoppDocument(uri, pageLoc);
	}

	async resolveCustomEditor(document: XoppDocument, webviewPanel: WebviewPanel, token: CancellationToken): Promise<void>
	{
		function pageNumber(file : string) : number
		{
			const m = file.match(/\d+/);

			if(m === null)
				throw Error("Bad file in temp directory");

			return parseInt(m[0]);
		}

		if(document.pageDir === null)
			return;

		var pages = (await fs.readdir(document.pageDir))
			.filter(x => x.endsWith(".png"))
			.sort((a,b) => pageNumber(a) - pageNumber(b))
			.map(f => webviewPanel.webview.asWebviewUri(
				Uri.joinPath(this.context.extensionUri, "cache", path.basename(document.pageDir as string), f)
			))
			.map(f => `<img src="${f}">`)
			.join("");

			// Default localResourceRoots prevents loading from cache, despite listing the extension path.
		webviewPanel.webview.options = {
			enableScripts: true
		}

		webviewPanel.webview.html = `<!DOCTYPE html><html lang="en"><head>
			<meta charset="UTF-8">
			<style>
				#pages img
				{
					// don't cap to viewport for zoom+translate
					max-width: none;
					max-height: none;
					width: 100%;
					// must have predictable size across zoom levels
					display: block;
					margin-bottom: 1%;
				}
			</style>
			<script>
				const maxZoom = 10.0;
				const minZoom = 0.2;
				const magnify = .5;
				const minimize = .1;
				var zoomLevel = 1.0;

				document.addEventListener("wheel", evnt => {
					if(!evnt.ctrlKey)
						return;

					// otherwise the webview zooms itself on top of this
					evnt.preventDefault();

					const zoomStep = zoomLevel > 1.0 ? magnify
						: zoomLevel < 1.0 ? minimize
							: evnt.deltaY < 0 ? magnify : minimize;

					const pages = document.getElementById("pages");
					// where the cursor sits relative to the corner that the pages scale about
					const box = pages.getBoundingClientRect();
					const anchorX = evnt.clientX - box.left;
					const anchorY = evnt.clientY - box.top;
					const previous = zoomLevel;

					zoomLevel = Math.max(minZoom, Math.min(maxZoom, zoomLevel - Math.sign(evnt.deltaY) * zoomStep));

					// zoom by changing container width, the actual zoom property behaves weird
					pages.style.width = \`\${zoomLevel * 100}%\`;

					// that moved the anchored pixel away from the cursor by exactly the change in scale
					const moved = zoomLevel / previous - 1;
					window.scrollBy(anchorX * moved, anchorY * moved);
				}, { passive: false })
			</script>
		</head><body><div id="pages">`
			+ pages
			+ '</div></body></html>';
	}

	public static readonly viewType = "xournalpp-preview.editor"
}