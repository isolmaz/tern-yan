-- Remembers which session file each pane's omp has open, as `omp_session_file` stays empty after a daemon restart until
-- omp has loaded the chat again. window.luau tells the files and reads `reopened`, the panes that still wait for omp,
-- through `tern.kv`. Only this half writes there: when two write at once, one of the changes is lost.
-- A `reopen` handler would name the file too, but with one Tern ignores the command omp gave for its restore.

-- Both by pane as text, as JSON has no number keys.
-- `get` raises when it can't read the store. The windows tell the files again, and nothing is written over it here.
local ok, stored = pcall(tern.kv.get, "files")
local files: { [string]: string } = if ok and stored then stored else {}
local reopened: { [string]: { file: string, at: number } } = {}

local function store()
	tern.kv.set("files", files)
	tern.kv.set("reopened", reopened)
end

local function save()
	local running = {}
	for _, info in tern.pane.list() do
		running[tostring(info.pane)] = true
	end
	-- Closing a pane fires no `pane_exited`.
	for key in files do
		if not running[key] then
			files[key], reopened[key] = nil, nil
		end
	end
	store()
end

-- A window names an omp's file: each window does, and again after its reload.
tern.on("message", function(ev)
	local key, file = tostring(ev.data.pane), ev.data.file
	if files[key] ~= file or reopened[key] then
		files[key], reopened[key] = file, nil
		save()
	end
	return true
end)

-- omp is what a pane with a file runs, and the first command of its shell after a restart, so the end is omp's.
-- A daemon that stops ends its plugins before its panes, which keeps the files for the next one.
for _, name in { "command_finished", "pane_exited" } do
	tern.on(name, function(ev)
		local key = tostring(ev.pane)
		if files[key] then
			files[key], reopened[key] = nil, nil
			save()
		end
	end)
end

-- Runs when the plugin reloads or is turned off, not when the daemon stops. What ends until the next load goes unheard,
-- and the windows reload after this half and tell the files of all that still run.
tern.on("unload", function()
	files, reopened = {}, {}
	store()
end)

-- The panes come back only after this, so `save` would drop them all.
for key, file in files do
	reopened[key] = { file = file, at = os.time() }
end
if ok then
	store()
end
