const axios = require("axios");
var fs = require("fs");
var path = require("path");
const { cpuUsage } = require("process");
const elementTypes = require("./elementTypes.js");
const fetcherLayout = require("./fetcherLayout.js");
const https = require("https");
const ntlm = require("./ntlm");
const httpsAgent = new https.Agent({
	keepAlive: true,
	rejectUnauthorized: false,
});
let method = "";
let pathStartsWith = "";

const client = axios.create({
	httpsAgent,
	agent: httpsAgent,
	withCredentials: true,
	shouldKeepAlive: true,
	keepAlive: true,
	keepAliveMsecs: 3000,
	maxRedirects: 1,
	"Access-Control-Allow-Origin": "*",
});

var options = {
	url: "",
	username: "xxxx",
	password: "zzzz",
	workstation: "",
	domain: "",
};

client.interceptors.response.use(
	(response) => {
		printOutput(3, "NTLM: Response:", response);
		return response;
	},
	(err) => {
		printOutput(3, "NTLM: Response error:", err);
		const error = err.response;
		if (
			error &&
			error.status === 401 &&
			error.headers["www-authenticate"] &&
			error.headers["www-authenticate"] === "Negotiate, NTLM" &&
			!err.config.headers["X-retry"]
		) {
			printOutput(3, "NTLM: sendType1Message");
			// TYPE 1 MESSAGE
			return sendType1Message();
		} else if (
			error &&
			error.status === 401 &&
			error.headers["www-authenticate"] &&
			error.headers["www-authenticate"].substring(0, 4) === "NTLM"
		) {
			// TYPE 2 MESSAGE PARSE ANS TYPE 3 MESSAGE SEND
			printOutput(3, "sendType3Message");
			return sendType3Message(error.headers["www-authenticate"]);
		}
		return err;
	},
);

client.interceptors.request.use((request) => {
	printOutput(3, "NTLM: Starting Request", request);
	return request;
});

const sendType1Message = () => {
	var type1msg = ntlm.createType1Message(options);
	return client({
		method: "get",
		url: options.url,
		headers: {
			Connection: "keep-alive",
			Authorization: type1msg,
		},
	});
};

const sendType3Message = (token) => {
	var type2msg = ntlm.parseType2Message(token, (err) => {
		console.log(err);
	});
	var type3msg = ntlm.createType3Message(type2msg, options);
	return client({
		method: "get",
		url: options.url,
		headers: {
			"X-retry": "false",
			Connection: "Close",
			Authorization: type3msg,
		},
	});
};

let endpoint = "";
let targetPath = "./";
let readOnly = false;
let debug = false;
let verboseLevel = 1;
let cleanFolders = false;
let noPut = false;
let ignoreJSONFiles = false;
const filenamesMap = {}; // Map of filenames so that children can lookup parents
let memoryFile = {}; // Map of files that are built in memory since they have multiple writes. Payload is { data: obj/string, mtime, indent }
const knownFiles = {}; // Map of created files. Used to know what files we have created.
const ignore = []; // Array of path's to ignore, e.g. "screen_definition/System screens"
const includeOnly = []; // Oposite of ignore, array of paths to only include. If array is empty, all is included.
const scrambleSecrets = []; // Array of path's to scramble secrets in, e.g. "Configuration.crmscript"
const onlyFiles = []; // From -f: files (or folders) to limit processing to, e.g. when pushing a few changed files
const onlyFilesMatched = {}; // -f entries that matched at least one element
let escapeCharacters = '.$:"<>#%&{}!@';
let escapeWith = "_";
let elementTypesToProcess = "ejscript";
let elementTypesSpecified = false; // Whether -y was given. Used by fetcher layout, where default is all
let layout = "expander"; // "expander" or "fetcher" (same folder/file structure as CRMScript Fetcher)
let includeBlockedVerbs = false; // Fetcher layout: write blocked_verbs (as names) to script .json files
let screenElementNameOnlyFromId = -1; // Using DB id as a part of the filename for screen_definition_element was a stupid ID. This variable allows for using name only (if set) for all new elements we create
let screenElementNameOnlyIds = []; // Better system, array of ids

// Summary of sync
const syncSentFiles = [];
const syncReceivedFiles = [];

// Information about how tables and fields should be stored in the filesystem
const dbToDisk = {
	extra_menus: {
		fields:
			"id,screen,label,url,target,icon_url,extra_info,order_pos,flags,base_program,extra_table,group_id",
	},
	ejscript: {
		cleanFolder: "ejscript",
		fields:
			"id,description,include_id,hierarchy_id.fullname,registered,updated,body",
		json: "id:Integer,name:String,include_id:String,folder:String,registered:String,updated:String,body:String",
		jsonFile: true,
		updateFields: ["id"],
		scriptFiles: ["body"],
		hasRegisteredUpdated: true,
		folderField: "hierarchy_id.fullname",
		filename: "ejscript/${folder}/${name}/${name}",
	},
	screen_definition: {
		cleanFolder: "screen_definition",
		fields:
			"id,name,id_string,hierarchy_id.fullname,screen_key,load_script_body,load_post_cgi_script_body,load_final_script_body,creation_script,warn_on_navigate,description,autosave",
		json: "id:Integer,name:String,id_string:String,folder:String,screen_key:String,load_script_body:String,load_post_cgi_script_body:String,load_final_script_body:String,creation_script:String,warn_on_navigate:Boolean,description:String,autosave:Boolean",
		updateFields: ["id", "name", "screen_key"],
		jsonFile: true,
		scriptFiles: [
			"load_script_body",
			"load_post_cgi_script_body",
			"load_final_script_body",
			"creation_script",
		],
		folderField: "hierarchy_id.fullname",
		filename: "screen_definition/${folder}/${name}/${name}",

		children: {
			screen_definition_element: {
				fields:
					"id,name,screen_definition.name,screen_definition.hierarchy_id.fullname,element_type,description,creation_script,order_pos,base_table,hide",
				json: "id:Integer,name:String,screen_definition:String,folder:String,element_type:Integer,description:String,creation_script:String,order_pos:integer,base_table:String,hide:Boolean",
				jsonFile: true,
				scriptFiles: ["creation_script"],
				folderField: "screen_definition.hierarchy_id.fullname",
				filename:
					"screen_definition/${folder}/${screen_definition}/screen_definition_element/${id}-${name}",
				order: "screen_definition_element.order_pos",
				where: [{ field: "screen_definition.id", operator: "gt", vaue: "0" }],
				children: {
					item_config: {
						fields: "id,domain,item_id,item_name,item_value",
						json: "id:Integer,domain:Integer,item_id:Integer,item_name:String,item_value:String",
						jsonFile: true,
						filenameLookup: "screen_definition_element:${item_id}",
						appendToJson: "config",
						where: [{ field: "domain", operator: "equals", value: "1" }],
					},
				},
			},
			screen_definition_action: {
				fields:
					"id,button,ejscript_body,screen_definition.name,screen_definition.hierarchy_id.fullname",
				json: "id:Integer,button:String,ejscript_body:String,screen_definition:String,folder:String",
				scriptFiles: ["ejscript_body"],
				folderField: "screen_definition.hierarchy_id.fullname",
				filename:
					"screen_definition/${folder}/${screen_definition}/screen_definition_action/${button}",
			},
			screen_definition_hidden: {
				fields: "id,variable,screen_definition,",
				json: "id:Integer,variable:String,screen_definition:String",
				jsonFile: true,
				filenameLookup: "screen_definition:${screen_definition}",
				appendToJson: "hidden",
			},
			/*
      screen_definition_language: {
        fields: "id,language,variable_name,variable_value,screen_definition.name,screen_definition.hierarchy_id.fullname",
        json: "id:Integer,language:String,variable_name:String,variable_value:String,screen_definition:String,folder:String",
        jsonFile: true,
        filenameLookup: "screen_definition:${screen_definition}",
        appendToJson: "language",
      },
      */
		},
	},
	screen_chooser: {
		cleanFolder: "screen_chooser",
		fields: "id,description,ejscript,registered,updated",
		json: "id:Integer,description:String,ejscript:String,registered:String,updated:String",
		updateFields: ["id", "ejscript"],
		hasRegisteredUpdated: true,
		scriptFiles: ["ejscript"],
		filename: "screen_chooser/${id}-${description}",
	},
	extra_tables: {
		cleanFolder: "extra_tables",
		fields:
			"id,table_name,name,search_header,view_entry_header,new_entry_header,edit_entry_header,hierarchy_id.fullname,display_field.field_name,description",
		json: "id:Integer,table_name:String,name:String,search_header:String,view_entry_header:String,new_entry_header:String,edit_entry_header:String,folder:String,display_field:String,description:String",
		jsonFile: true,
		filename: "extra_tables/${folder}/${table_name}",
		folderField: "hierarchy_id.fullname",
		children: {
			extra_fields: {
				fields:
					"id,domain,extra_table,target_extra_table.table_name,field_name,name,default_value,type,flags,params,description",
				json: "id:Integer,domain:Integer,extra_table:Integer,target_extra_table:String,field_name:String,name:String,default_value:String,type:Integer,flags:Integer,params:String,description:String",
				filenameLookup: "extra_tables:${extra_table}",
				order: "extra_fields.order_pos",
				jsonFile: true,
				appendToJson: "extra_fields",
				folderField: "extra_table.hierarchy_id.fullname",
			},
		},
	},
};

function printOutput(level, message) {
	if (level <= verboseLevel) console.log(message);
}

function parseDateTimeString(s) {
	if (!s) return null;
	var b = s.split(/\D+/);
	return new Date(b[0], --b[1], b[2], b[3], b[4], b[5]);
}

function buildDateTimeString(d) {
	var tzo = -d.getTimezoneOffset(),
		dif = tzo >= 0 ? "+" : "-",
		pad = function (num) {
			var norm = Math.floor(Math.abs(num));
			return (norm < 10 ? "0" : "") + norm;
		};
	return (
		d.getFullYear() +
		"-" +
		pad(d.getMonth() + 1) +
		"-" +
		pad(d.getDate()) +
		" " +
		pad(d.getHours()) +
		":" +
		pad(d.getMinutes()) +
		":" +
		pad(d.getSeconds())
	);
}

function evaluateTemplate(template, obj) {
	for (const key in obj)
		template = template.split("${" + key + "}").join(obj[key]);
	return template;
}

function printFileStatus(filename, status) {
	let tmp = "* " + filename;
	while (tmp.length < 60) tmp += ".";
	tmp += ": " + status;
	printOutput(2, tmp);
}

async function putElement(elementInfo, element, mtime) {
	if (readOnly) return;

	// Never push files that have their secrets scrambled locally, as that would overwrite the secrets in the database
	for (const scriptFile of elementInfo.scriptFiles) {
		const filename = targetPath + element.filename + "." + scriptFile + ".crmscript";
		if (fileShouldBeScrambled(filename)) {
			printOutput(0, "\r\nWarning: not pushing " + filename + " since it matches --scrambleSecrets");
			return false;
		}
	}

	// Build object to save
	const obj = {};
	for (const updateField of elementInfo.updateFields)
		obj[updateField] = element[updateField];
	for (const scriptFile of elementInfo.scriptFiles)
		obj[scriptFile] = fs.readFileSync(
			targetPath + element.filename + "." + scriptFile + ".crmscript",
			"utf8",
		);

	if (elementInfo.hasRegisteredUpdated)
		obj.updated = buildDateTimeString(mtime);
	if (noPut === false) {
		const response = await axios.post(
			endpoint + "&table=" + elementInfo.table,
			obj,
		);
	}
	return true;
}

// Check if file should be ignored. If so, then return true.
function fileShouldBeIgnored(filename) {
	let result = false;
	for (const path of ignore) {
		if (
			path.length > 1 &&
			path[0] === "*" &&
			filename.indexOf(path.substring(1)) >= 0
		)
			result = true;

		const fullPath = targetPath + path;
		if (path.length > 0 && filename.substring(0, fullPath.length) === fullPath)
			result = true;
	}

	// If includeOnly array has items, then we only write files where the filename matches at least one of the includeOnly entries
	if (includeOnly.length > 0) {
		result = true;
		for (const path of includeOnly) {
			if (filename.indexOf(path) >= 0) result = false;
		}
		printOutput(
			3,
			"includeOnly specified: " + filename + ", should be ignored: " + result,
		);
	}

	return result;
}

function fileShouldBeScrambled(filename) {
	let result = false;
	for (const path of scrambleSecrets) {
		if (path.length > 1 && filename.indexOf(path.substring(1)) >= 0) {
			result = true;
		}
	}
	return result;
}

function scrambleData(data) {
	return data.replace(/"([^"\\]|\\.)*"/g, (match) => {
		return '"' + "_".repeat(match.length - 2) + '"';
	});
}

function createFolderAndFile(filename, data, mtime, writeEmpty) {
	if (data || (writeEmpty === true && data === "")) {
		if (!fileShouldBeIgnored(filename)) {
			const targetFolder = path.dirname(filename);
			fs.mkdirSync(targetFolder, { recursive: true });

			// Write file if content is different. We ignore \r in comparing. Skip .json files if so asked.
			if (
				ignoreJSONFiles === false ||
				path.extname(filename).toLowerCase() !== ".json"
			) {
				let existingData = null;

				if (fileShouldBeScrambled(filename)) {
					data = scrambleData(data);
				}

				if (fs.existsSync(filename))
					existingData = fs.readFileSync(filename, "utf8").replace(/\r/g, "");
				if (existingData !== data.replace(/\r/g, "")) {
					fs.writeFileSync(filename, data);
				}
				if (mtime) fs.utimesSync(filename, mtime, mtime);
			}
		}

		knownFiles[filename] = true;
	}
}

// Normalize a path for comparison: absolute, forward slashes, lower case (Windows/macOS are case insensitive)
function normalizePath(p) {
	return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

// Resolve -f entries. Each entry can be relative to the current folder or to -t. Must be called after -t is known
function resolveOnlyFiles() {
	return onlyFiles.map((f) => {
		const candidates = [f, targetPath + f].filter((c) => fs.existsSync(c));
		if (candidates.length === 0) {
			printOutput(0, "Warning: -f " + f + " does not exist");
			candidates.push(targetPath + f);
		}
		return {
			arg: f,
			paths: candidates.map((c) => {
				let n = normalizePath(c);
				if (fs.existsSync(c) && fs.statSync(c).isDirectory()) n += "/"; // Folder: match everything below
				return n;
			}),
		};
	});
}
let resolvedOnlyFiles = [];

// Get all local files used to store the element
function getFilesForElement(elementInfo, element) {
	const files = [];
	if (elementInfo.jsonFile === true)
		files.push(targetPath + element.filename + ".json");
	if (elementInfo.scriptFiles)
		for (const scriptFile of elementInfo.scriptFiles)
			files.push(
				targetPath + element.filename + "." + scriptFile + ".crmscript",
			);
	return files;
}

// If -f is used, return true if element is stored in one of the given files (or below one of the given folders)
function elementIsInOnlyFiles(elementInfo, element) {
	if (onlyFiles.length === 0) return true;
	const files = getFilesForElement(elementInfo, element).map(normalizePath);
	let result = false;
	for (const onlyFile of resolvedOnlyFiles)
		for (const p of onlyFile.paths)
			for (const file of files)
				if (p.endsWith("/") ? file.startsWith(p) : file === p) {
					onlyFilesMatched[onlyFile.arg] = true;
					result = true;
				}
	return result;
}

function getAttributesExceptScriptfiles(elementInfo, element) {
	// Copy out all attributes from element, except the ones in scriptFiles
	const obj = {};
	for (const key in element) {
		if (!elementInfo.scriptFiles || elementInfo.scriptFiles.indexOf(key) < 0)
			obj[key] = element[key];
	}

	return obj;
}

// Special code to append to INFO.html file
function appendToNavigationFile(filename, element) {
	if (!(filename in memoryFile)) memoryFile[filename] = { data: "" };

	let indent = memoryFile[filename].indent || 0;
	if (element.element_type === 301 && indent > 0) indent--;
	else {
		let line =
			"    ".repeat(indent) +
			elementTypes.elementTypes["_" + element.element_type] +
			": " +
			(element.name ? element.name : "(no name)") +
			" <a href='./screen_definition_element/" +
			path.basename(element.filename) +
			".json'></a><br>\r\n";
		memoryFile[filename].data += line;
		if (element.element_type >= 201 && element.element_type < 300) indent++;
	}
	memoryFile[filename].indent = indent;
}

function writeMemoryFiles() {
	for (filename in memoryFile) {
		let data = memoryFile[filename].data;
		if (typeof data !== "string") data = JSON.stringify(data, null, 4);
		createFolderAndFile(filename, data, memoryFile[filename].mtime);
	}
	memoryFile = {};
}

async function getElement(elementInfo, element) {
	if (readOnly) return;

	// Special hardcoded rules for now
	if (elementInfo.table === "item_config" && element.item_name === "body") {
		createFolderAndFile(
			targetPath + element.filename + ".body.crmscript",
			element.item_value,
			element.mtime,
		);
		return;
	}

	// Build main json file
	const jsonFilename = targetPath + element.filename + ".json";
	if (elementInfo.jsonFile === true) {
		const data = getAttributesExceptScriptfiles(elementInfo, element);
		if (elementInfo.appendToJson) {
			if (!(jsonFilename in memoryFile))
				memoryFile[jsonFilename] = { data: {} };

			json = memoryFile[jsonFilename].data;
			json[elementInfo.appendToJson] = json[elementInfo.appendToJson] || [];
			json[elementInfo.appendToJson].push(data);
		} else {
			memoryFile[jsonFilename] = { data: data, mtime: element.mtime };
		}

		// Create navigation file for screen_definition
		if (elementInfo.table === "screen_definition_element") {
			let folder = path.dirname(targetPath + element.filename).split("/");
			folder = folder.splice(0, folder.length - 1);
			appendToNavigationFile(folder.join("/") + "/_elements.html", element);
		}
	}

	// Build script files
	if (elementInfo.scriptFiles)
		for (const scriptFile of elementInfo.scriptFiles)
			createFolderAndFile(
				targetPath + element.filename + "." + scriptFile + ".crmscript",
				element[scriptFile],
				element.mtime,
			);
}

// Get the newest mtime for any of the files used to store the element
function getMtimeForElement(elementInfo, element) {
	const files = getFilesForElement(elementInfo, element);

	let mtime = null;
	for (file of files) {
		if (fs.existsSync(file)) {
			const tmp = fs.statSync(file).mtime;
			if (tmp > mtime) {
				mtime = tmp;
				mtime.setSeconds(mtime.getSeconds(), 0); // Clear milliseconds
			}
		}
	}
	return mtime;
}

async function checkElement(elementInfo, element, method) {
	if (!elementIsInOnlyFiles(elementInfo, element)) return;
	const mtime = getMtimeForElement(elementInfo, element);

	if (method === "status") {
		if (element.mtime === null)
			printFileStatus(element.filename, "     no date in database");
		else if (element.mtime > mtime || mtime === null)
			printFileStatus(element.filename, "(<== database)");
		else if (element.mtime < mtime)
			printFileStatus(element.filename, "(==> database)");
		else printFileStatus(element.filename, "     unchanged");
	} else if (method === "get") {
		printFileStatus(element.filename, " <== forced get");
		await getElement(elementInfo, element);
	} else if (method === "put") {
		if (!elementInfo.updateFields || !elementInfo.scriptFiles) return; // Table does not support put
		printFileStatus(element.filename, " ==> forced put");
		if (await putElement(elementInfo, element, mtime))
			syncSentFiles.push(element.filename);
	} else if (method === "sync") {
		if (element.mtime === null)
			printFileStatus(
				element.filename,
				"     no date in database, cannot sync",
			);
		else if (element.mtime > mtime || mtime === null) {
			printFileStatus(element.filename, " <== database");
			await getElement(elementInfo, element);
			syncReceivedFiles.push(element.filename);
		} else if (element.mtime < mtime) {
			printFileStatus(element.filename, " ==> database");
			if (await putElement(elementInfo, element, mtime))
				syncSentFiles.push(element.filename);
		} else printFileStatus(element.filename, "     unchanged");
	}
}

String.prototype.myReplaceAll = function (search, replacement) {
	var target = this;
	return target.split(search).join(replacement);
};

async function checkElements(elementInfo, elements, method) {
	if (elements && Array.isArray(elements)) {
		let counter = 1;
		for (const element of elements) {
			if (verboseLevel >= 1)
				process.stdout.write(
					"\r - " + elementInfo.table + ": " + counter + "/" + elements.length,
				);
			counter++;
			// Special hardcoded conversion of extra_fields on regular tables
			if (elementInfo.table === "extra_fields" && element.domain !== 16) {
				element.filename =
					"extra_tables/" +
					{
						_1: "person",
						_2: "contact",
						_4: "ticket",
						_8: "ej_message",
						_32: "ejuser",
						_64: "ej_category",
						_128: "kb_entry",
						_256: "kb_category",
					}["_" + element.domain];
			}

			if (element.filename) {
			} // Do nothing
			else if (elementInfo.filename) {
				// Hack to get some better element names without DB id
				let tmp = elementInfo.filename;
				if (
					elementInfo.table === "screen_definition_element" &&
					((screenElementNameOnlyFromId > 0 &&
						element.id >= screenElementNameOnlyFromId) ||
						screenElementNameOnlyIds.indexOf(element.id) >= 0) &&
					element.name
				)
					tmp = tmp.replace("${id}-", "");

				element.filename = evaluateTemplate(tmp, element);
			} else if (elementInfo.filenameLookup)
				element.filename =
					filenamesMap[evaluateTemplate(elementInfo.filenameLookup, element)];
			else element.filename = element.folder + "/" + element.name;
			if (elementInfo.hasRegisteredUpdated === true)
				element.mtime = parseDateTimeString(
					element.updated ? element.updated : element.registered,
				);

			if (element.filename) {
				element.filename = element.filename.replace("//", "/"); // Fix for files on root, where folder will become //

				// Escape illegal characters in filename
				for (let i = 0; i < escapeCharacters.length; i++) {
					element.filename = element.filename.myReplaceAll(
						escapeCharacters[i],
						escapeWith,
					);
				}
				filenamesMap[elementInfo.table + ":" + element.id] = element.filename; // Remember filename in case children use it
				await checkElement(elementInfo, element, method);
			}
		}
		if (verboseLevel >= 1) process.stdout.write("...done\r\n");
	}
}

// Add where clause to url, by automatically finding next correct index (whereField.0, whereField.1, etc)
function addWhereClause(url, field, operator, value) {
	var index = 0;
	while (url.indexOf("whereField." + index) >= 0) index++;

	url +=
		"&whereField." +
		index +
		"=" +
		encodeURIComponent(field) +
		"&whereOperator." +
		index +
		"=" +
		encodeURIComponent(operator) +
		"&whereValue." +
		index +
		"=" +
		encodeURIComponent(value);

	return url;
}

function getAllFiles(allFiles, path) {
	const entries = fs.readdirSync(path, { withFileTypes: true });
	for (const entry of entries) {
		const name = path + "/" + entry.name;
		if (entry.isDirectory()) getAllFiles(allFiles, name);
		else allFiles[name] = true;
	}
}

function deleteUnknownFiles(path) {
	const allFiles = {};
	getAllFiles(allFiles, path);
	for (const filename in allFiles) {
		if (!(filename in knownFiles)) {
			if (!fileShouldBeIgnored(filename)) {
				printOutput(1, "Deleting unknown file: " + filename);
				fs.unlinkSync(filename);
			}
		}
	}
}

async function doTable(
	elementInfo,
	elementType,
	method,
	pathStartsWith,
	isTopLevel,
) {
	printOutput(2, "doTable: " + elementType);

	elementInfo.table = elementType; // Update elementInfo to know it's own table/name

	let url =
		endpoint +
		"&table=" +
		encodeURIComponent(elementType) +
		"&fields=" +
		encodeURIComponent(elementInfo.fields) +
		"&json=" +
		encodeURIComponent(elementInfo.json);

	// Add path restriction, except for tables that ignore this
	if (pathStartsWith != "" && elementInfo.ignorePathStartsWith !== true) {
		url = addWhereClause(
			url,
			elementInfo.folderField,
			"beginsWith",
			pathStartsWith,
		);
	}

	// Add custom where clauses
	if (elementInfo.where) {
		for (const where of elementInfo.where)
			url = addWhereClause(url, where.field, where.operator, where.value);
	}

	// Add order
	if (elementInfo.order) {
		url += "&order=" + encodeURIComponent(elementInfo.order);
	}

	printOutput(3, url);
	options.url = url;
	const response = await client({ method: "get", url: url });
	printOutput(3, response.data);
	await checkElements(elementInfo, response.data[elementType], method);

	// Sub tables
	for (const child in elementInfo.children)
		await doTable(elementInfo.children[child], child, method, pathStartsWith);

	if (isTopLevel) {
		// Navigation files
		writeMemoryFiles();

		// Clean folder if required. Only for method "get"
		if (cleanFolders && method === "get" && elementInfo.cleanFolder)
			deleteUnknownFiles(targetPath + elementInfo.cleanFolder);
	}
}

function usage(error) {
	if (error) {
		printOutput(0, error);
		process.exitCode = 1;
	}
	printOutput(
		0,
		"Usage: node ExpanderSync [-e endpoint] [-m 'status'|'sync'|'get'|'put'] [-y elementType,elementType|'ejscript'] [-p pathStartsWith]\r\n" +
			"[-t targetPath] [-v verboseLevel|1] [--cleanFolders] [--noPut] [--ignoreJSONFiles] [--ejscriptCorrectFolder]\r\n" +
			"[--configFile filename] (JSON file with a \"parameters\" array of command line parameters)\r\n" +
			"[-f file|folder]* (only process elements stored in these files, relative to current folder or -t)\r\n" +
			"[--dumpTable tableName fields id-range]\r\n" +
			"[--escapeCharacters charsToEscape] [--escapeWith stringToReplaceWith]\r\n" +
			"[--screenElementNameOnlyFromId id] [--screenElementNameOnlyIds id-range]\r\n" +
			"[--ignore searchString]* [--includeOnly searchString]* [--scrambleSecrets searchStringFilename]*\r\n" +
			"[--layout 'expander'|'fetcher'] (fetcher: -e must point to the crmscript_fetcher script for -m get (default),\r\n" +
			"  or to the ExpanderSync script for -m put with -f.\r\n" +
			"  -y scripts,triggers,screens,screen_choosers,scheduled_tasks,extra_tables, default all)\r\n" +
			"[--include-blocked-verbs] (fetcher: write blocked_verbs to script .json files, e.g. \"BlockPOST,BlockPUT\")",
	);
}

/*
  Calculate a string of ids based on supported idRange syntax, which is like this: 1-10,22,33-40,!35-37,!39
  Single numbers are straight forward, ranges are inclusive, ! means to remove these ones (must have been added first)
*/
function calculateIdRange(idRange, returnAsArray) {
	let ids = [];
	const parts = idRange.split(",");
	for (let part of parts) {
		let remove = false; // Whether to remove this part
		if (part.substring(0, 1) === "!") {
			remove = true;
			part = part.substring(1);
		}
		const startEnd = part.split("-");
		if (startEnd.length === 1)
			// Single digit
			startEnd.push(startEnd[0]); // Convert to [start, start], i.e. array of same value twice
		const start = parseInt(startEnd[0]);
		const end = parseInt(startEnd[1]);
		if (start > end)
			throw "calculateIdRange: start cannot be larger than end: " + part;
		if (end - start > 500) throw "calculateIdRange: range is too long: " + part;

		if (remove) {
			for (let i = start; i <= end; i++) ids = ids.filter((v) => v !== i);
		} else {
			for (let i = start; i <= end; i++) ids.push(i);
		}
	}

	if (returnAsArray === true) return ids;
	return ids.join(",");
}

function addDumpTable(table, fields, idRange) {
	const json = fields
		.split(",")
		.map((e) => e + ":String")
		.join(",");

	dbToDisk[table] = {
		cleanFolder: "data/" + table,
		fields: fields,
		jsonFile: false,
		filename: "data/" + table + "/${id}.json",
		jsonFile: true,
		json: json,
		ignorePathStartsWith: true,
		where:
			idRange === "ALL"
				? []
				: [
						{
							field: "id",
							operator: "in",
							value: calculateIdRange(idRange),
						},
					],
	};
	elementTypesToProcess += "," + table;
}

function loadConfigFile(filename) {
	let rawdata = fs.readFileSync(filename);
	let config = JSON.parse(rawdata);
	if (config.parameters && Array.isArray(config.parameters)) {
		return parseArgs(config.parameters);
	}
	return true;
}

function parseArgs(myArgs) {
	for (var i = 0; i < myArgs.length; i++) {
		if (myArgs[i] === "--configFile" && i + 1 < myArgs.length) {
			if (!loadConfigFile(myArgs[++i])) return false;
		} else if (myArgs[i] === "-e" && i + 1 < myArgs.length)
			endpoint = myArgs[++i];
		else if (myArgs[i] === "-m" && i + 1 < myArgs.length) method = myArgs[++i];
		else if (myArgs[i] === "-p" && i + 1 < myArgs.length)
			pathStartsWith = myArgs[++i];
		else if (myArgs[i] === "-t" && i + 1 < myArgs.length)
			targetPath = myArgs[++i];
		else if (myArgs[i] === "-y" && i + 1 < myArgs.length) {
			elementTypesToProcess = myArgs[++i];
			elementTypesSpecified = true;
		} else if (myArgs[i] === "--layout" && i + 1 < myArgs.length)
			layout = myArgs[++i];
		else if (myArgs[i] === "-v" && i + 1 < myArgs.length)
			verboseLevel = parseInt(myArgs[++i]);
		else if (myArgs[i] === "--ignore" && i + 1 < myArgs.length)
			ignore.push(myArgs[++i].replace("|", " "));
		else if (myArgs[i] === "--scrambleSecrets" && i + 1 < myArgs.length)
			scrambleSecrets.push(myArgs[++i].replace("|", " "));
		else if (myArgs[i] === "--includeOnly" && i + 1 < myArgs.length)
			includeOnly.push(myArgs[++i].replace("|", " "));
		else if (myArgs[i] === "-f" && i + 1 < myArgs.length)
			onlyFiles.push(myArgs[++i]);
		else if (myArgs[i] === "--cleanFolders") cleanFolders = true;
		else if (myArgs[i] === "--include-blocked-verbs") includeBlockedVerbs = true;
		else if (myArgs[i] === "--noPut") noPut = true;
		else if (myArgs[i] === "--ignoreJSONFiles") ignoreJSONFiles = true;
		else if (myArgs[i] === "--ejscriptCorrectFolder")
			dbToDisk.ejscript.filename = "ejscript/${folder}/${name}"; // No separate subfolder per script
		else if (myArgs[i] === "--escapeCharacters" && i + 1 < myArgs.length)
			escapeCharacters = myArgs[++i];
		else if (myArgs[i] === "--escapeWith" && i + 1 < myArgs.length)
			escapeWith = myArgs[++i];
		else if (myArgs[i] === "--dumpTable" && i + 3 < myArgs.length)
			addDumpTable(myArgs[++i], myArgs[++i], myArgs[++i]);
		else if (
			myArgs[i] === "--screenElementNameOnlyFromId" &&
			i + 1 < myArgs.length
		)
			screenElementNameOnlyFromId = parseInt(myArgs[++i]);
		else if (
			myArgs[i] === "--screenElementNameOnlyIds" &&
			i + 1 < myArgs.length
		)
			screenElementNameOnlyIds = calculateIdRange(myArgs[++i], true);
		else {
			usage("Error: unknown parameter: " + myArgs[i]);
			return false;
		}
	}
	return true;
}

async function main() {
	const myArgs = process.argv.slice(2);
	const methods = ["status", "sync", "get", "put"];

	if (!parseArgs(myArgs)) return;

	if (targetPath !== "" && !targetPath.endsWith("/") && !targetPath.endsWith("\\"))
		targetPath += "/";

	if (layout === "fetcher") {
		if (method === "") method = "get";
		if ((method !== "get" && method !== "put") || !endpoint)
			return usage("Error: fetcher layout requires -e and only supports -m get or -m put");
		if (method === "put" && onlyFiles.length === 0)
			return usage("Error: -m put in fetcher layout requires -f");
		if (method === "get" && onlyFiles.length > 0)
			return usage("Error: -f is only supported with -m put in fetcher layout");
		if (method === "put") {
			if (noPut) printOutput(0, "noPut is true, no files will be pushed to server!");
			try {
				const sent = await fetcherLayout.put({
					files: onlyFiles,
					targetPath: targetPath,
					endpoint: endpoint,
					noPut: noPut,
					client: client,
					options: options,
					post: (url, obj) => axios.post(url, obj),
					formatDate: buildDateTimeString,
					isScrambled: fileShouldBeScrambled,
					printOutput: printOutput,
				});
				if (sent.length > 0)
					printOutput(0, (noPut ? "Would send (--noPut): " : "Sent: ") + "\r\n- " + sent.join("\r\n- ") + "\r\n");
				else printOutput(0, "Nothing sent");
			} catch (e) {
				printOutput(0, "Error: " + e);
				process.exitCode = 1;
				return;
			}
			printOutput(1, "Done");
			return;
		}
		try {
			await fetcherLayout.run({
				client: client,
				options: options,
				endpoint: endpoint,
				targetPath: targetPath,
				groupList: elementTypesSpecified ? elementTypesToProcess : null,
				cleanFolders: cleanFolders,
				includeBlockedVerbs: includeBlockedVerbs,
				verboseLevel: verboseLevel,
				knownFiles: knownFiles,
				writeFile: (filename, data) => createFolderAndFile(filename, data, null, true),
				isIgnored: fileShouldBeIgnored,
				printOutput: printOutput,
			});
		} catch (e) {
			printOutput(0, "Error: " + e);
			process.exitCode = 1;
			return;
		}
		printOutput(1, "Done");
		return;
	}
	if (layout !== "expander") return usage("Error: unknown layout: " + layout);

	if (methods.indexOf(method) < 0 || !endpoint) return usage();

	if (onlyFiles.length > 0) {
		resolvedOnlyFiles = resolveOnlyFiles();
		if (cleanFolders) {
			printOutput(0, "--cleanFolders is ignored when -f is used");
			cleanFolders = false;
		}
	}

	if (noPut)
		printOutput(0, "noPut is true, no files will be pushed to server!");

	printOutput(1, ""); // Blank line
	const tmp = elementTypesToProcess.split(",");
	for (elementType of tmp) {
		printOutput(1, "ElementType: " + elementType);
		if (!(elementType in dbToDisk)) {
			printOutput(0, "Unsupported element type: " + elementType);
			return;
		}

		await doTable(
			dbToDisk[elementType],
			elementType,
			method,
			pathStartsWith,
			true,
		);
	}

	if (method === "put") {
		if (syncSentFiles.length > 0)
			printOutput(
				0,
				(noPut ? "Would send (--noPut): " : "Sent: ") +
					"\r\n- " +
					syncSentFiles.join("\r\n- ") +
					"\r\n",
			);
		else printOutput(0, "Nothing sent");
	}

	for (const f of onlyFiles)
		if (!onlyFilesMatched[f])
			printOutput(
				0,
				"Warning: -f " + f + " did not match anything in the database (check -y, -p and -t. New scripts must be created in SuperOffice first)" +
					([f, targetPath + f].some((c) => fs.existsSync(c) && !fs.statSync(c).isDirectory() && !fetcherLayout.locateFile(c).error)
						? "\r\nThis looks like a CRMScript Fetcher file. Use --layout fetcher"
						: ""),
			);

	if (method === "sync" && verboseLevel < 2) {
		if (syncSentFiles.length > 0)
			printOutput(
				0,
				"Sent files: \r\n- " + syncSentFiles.join("\r\n- ") + "\r\n",
			);
		else printOutput(0, "No sent files");
		if (syncReceivedFiles.length > 0)
			printOutput(
				0,
				"Received files: \r\n- " + syncReceivedFiles.join("\r\n- ") + "\r\n",
			);
		else printOutput(0, "No received files");
	}

	printOutput(1, "Done"); // Blank line
}

main();
