-- Adapter between this Tern window and the Node core (core/main.mjs): window state goes out as `live`, the core's
-- `do` messages become Tern calls, its models go to the sidebar bundle. styles/chrome.css hides Tern's own list only
-- while the bundle's root is drawn, so unmounting or a failed bundle brings that list back.

local MOUNT = "sidebar"
local ACTION = "plugin." .. tern.plugin.id .. "."
local SOON_MS, LATER_MS, REREAD_MS = 50, 500, 5000
local RETRY_MS = { 1000, 3000, 10000 }
local FAILURES_MS = 60000
local REPORT_MS = 1000 -- between looks for the file of a starting omp, as no event tells of it
local START_S = 120 -- how long a reopened pane that names no file counts as a starting omp

local i18n = tern.i18n

local KEYS_OF = {
	new_tab = "tab",
	rename_tab = "ternRename",
	copy_session_link = "link",
	close_tab = "close",
	[ACTION .. "next"] = "next",
	[ACTION .. "search"] = "search",
	[ACTION .. "attention"] = "bell",
	[ACTION .. "new"] = "new",
	[ACTION .. "settings"] = "settings",
	[ACTION .. "native"] = "native",
}
for n = 1, 9 do
	KEYS_OF[ACTION .. "go" .. n] = "go"
end
-- Rows of our menus that run a command of Tern carry Tern's own name for it.
local LABELLED = {
	new_tab = true,
	close_tab = true,
	rename_tab = true,
	copy_session_link = true,
	move_pane_to_session = true,
	move_tab_to_window = true,
	theme = true,
	switch_host = true,
	check_for_updates = true,
	reload_plugins = true,
	help = true,
}
local MAC = tern.runtime.os == "macos"
local KEY_WORDS = {
	ctrl = if MAC then "⌃" else "Ctrl",
	alt = if MAC then "⌥" else "Alt",
	shift = "⇧",
	cmd = if MAC then "⌘" elseif tern.runtime.os == "linux" then "Super" else "Win",
	up = "↑",
	down = "↓",
	left = "←",
	right = "→",
}

local child: Child? = nil
local retry: TimerHandle? = nil
local failures: { number } = {}
local fresh = false -- no model has come from the running core yet

-- Kinds of panes whose tab gets an icon of its own.
local ICONED = table.freeze({ git = true, file = true, files = true, browser = true })

local mounted = false
local broken = false -- the bundle failed; only the user mounts it again
local chosen: boolean? = nil -- true: the user asked this window for Tern's own list, false: for ours
local model: any = nil
local cue: { n: number, name: string }? = nil
local cues = 0

local vertical = true
local lastLive = ""
local keys: { [string]: { string } } = {} -- the chords in effect, by the bundle's name for the command
local lastKeys = ""
local pending: TimerHandle? = nil
local due = 0
local agentAt: { [number]: any } = {} -- pane -> its row in the last `live`
local titled: { [number]: string } = {} -- tab -> the name `open` gave it, until omp titles it
local reopened: { [string]: { file: string, at: number } } = {} -- host.luau's panes whose omp has not named its file
local told: { [number]: string } = {} -- pane -> the file host.luau knows from this window

-- A message for the window; the catalogs keep these under `win`.
local function say(key: string, args: { [string]: any }?): string
	return i18n.t("win.say." .. key, args)
end

-- A bundle can only look messages up, so Tern writes the spans, percentages and command names for it here.
local words: any

local digits: { [string]: string } = {}

-- Tern writes some spans with Latin digits in a language that has its own.
local function age(minutes: number): string
	return (string.gsub(i18n.ago(0, { now = minutes * 60 }), "%d", digits))
end

-- With the smaller unit after the larger one, as `c.span` of the bundle writes it.
local function span(minutes: number): string
	minutes = math.max(minutes, 1)
	local i = #words.at
	while words.at[i] > minutes do
		i -= 1
	end
	local rest = minutes - words.at[i]
	return if rest >= 1 then words.spans[i] .. " " .. age(rest) else words.spans[i]
end

local function percent(n: number): string
	return i18n.number(n / 100, { percent = true })
end

local function readWords()
	local at, spans = {}, {}
	for n = 0, 9 do
		digits[tostring(n)] = i18n.number(n)
	end
	local function learn(minutes: number)
		local text = age(minutes)
		if text ~= spans[#spans] then
			table.insert(at, minutes)
			table.insert(spans, text)
		end
	end
	for n = 0, 59 do
		learn(n)
	end
	for n = 1, 23 do
		learn(n * 60)
	end
	for n = 1, 366 do
		learn(n * 1440)
	end
	for n = 2, 10 do
		learn(n * 525960)
	end
	words = {
		tag = i18n.locale(),
		rtl = i18n.dir() == "rtl",
		at = at,
		spans = spans,
		digits = digits,
		-- What stands before and after the number: "%" and "" in Turkish.
		percent = string.split(percent(1), digits["1"]),
		point = string.sub(i18n.number(1.5, { decimals = 1 }), #digits["1"] + 1, -#digits["5"] - 1),
		labels = {},
	}
end

local function readLabels(cx: WindowCx)
	for _, action in cx.actions:list() do
		if LABELLED[action.id] then
			words.labels[action.id] = action.label
		end
	end
end

-- Setting names are not part of the plugin API, so an unknown one reads as unset.
local function pref(cx: WindowCx, key: string): any
	local ok, value = pcall(function()
		return cx.settings:get(key)
	end)
	return if ok and value ~= tern.json.null and value ~= "" then value else nil
end

local function lowerPref(cx: WindowCx, key: string): string
	return string.lower(tostring(pref(cx, key) or ""))
end

-- False when no core takes it: the child may have ended before its `exit` arrives.
local function write(line: string): boolean
	local to = child
	return to ~= nil and (pcall(function()
		to:write(line .. "\n")
	end))
end

local function send(message: any): boolean
	return child ~= nil and write(tern.json.encode(message))
end

local function act(action: string, ...: string): boolean
	return send({ t = "ui", a = action, v = tern.json.array({ ... }) })
end

-- The second result tells whether an omp is still starting in a pane that Tern reopened.
local function readLive(cx: WindowCx): (any, boolean)
	local locked, remote = {}, {}
	for _, session in cx.session:sessions() do
		locked[session.id] = session.locked
	end
	for _, host in cx.hosts:list() do
		if host.kind == "remote" then
			for _, session in host.sessions do
				remote[session] = true
			end
		end
	end

	local tabs, rowOf = tern.json.array({}), {}
	for _, tab in cx.session:tabs() do
		local row = {
			id = tab.id,
			pos = tab.position,
			name = tab.name,
			title = tab.title,
			cwd = tab.cwd,
			program = tab.program,
			color = tab.color,
			panes = tab.panes,
			busy = false,
			locked = locked[tab.session] == true,
			remote = remote[tab.session],
		}
		rowOf[tab.id] = row
		table.insert(tabs, row)
	end

	-- Tern has no "window is active" call. It leaves an alert on the focused pane only while nobody is looking at it.
	local here, focused, active = cx.session:focused(), nil, true
	-- `tab.busy` counts the shell command an idle omp chat runs as, so only panes without a live agent count.
	local tabOf, busyIn = {}, {}
	for _, pane in cx.session:panes() do
		tabOf[pane.pane] = pane.tab
		local row = pane.tab and rowOf[pane.tab]
		if row then
			-- A tab with panes of different kinds is none of them.
			local what = if ICONED[pane.kind or ""] then pane.kind else ""
			row.what = if row.what == nil or row.what == what then what else ""
		end
		if pane.busy and pane.tab then
			busyIn[pane.pane] = rowOf[pane.tab]
		end
		if pane.pane == here then
			focused, active = pane.tab, not pane.alert
		end
	end

	-- `get` raises when it can't read the store; the entries read last still hold then.
	local ok, stored = pcall(tern.kv.get, "reopened")
	if ok then
		reopened = stored or {}
	end

	local agents, starting, telling = tern.json.array({}), false, {}
	agentAt = {}
	for _, agent in cx.agents:list() do
		local tab = tabOf[agent.pane]
		local tabRow = if tab then rowOf[tab] else nil
		local file = if tabRow and tabRow.remote then nil else agent.omp_session_file
		local entry = nil
		if tabRow and not tabRow.remote and agent.state ~= "exited" then
			entry = reopened[tostring(agent.pane)]
			if entry and os.time() - entry.at >= START_S then
				entry = nil
			end
			if file then
				-- One told before is not told again while the entry stands: after a daemon restart an open window can
				-- still show the file of the omp that ended, and telling it would drop the entry too early.
				if told[agent.pane] ~= file then
					local pane = agent.pane
					cx.hosts:send("local", { pane = pane, file = file }):next(function(_, err)
						if err then
							told[pane] = nil
						end
					end)
				end
				telling[agent.pane] = file
				entry = nil
			end
		end
		starting = starting or entry ~= nil
		local row = {
			pane = agent.pane,
			tab = tab,
			state = agent.state,
			file = file or (entry and entry.file),
			cwd = agent.cwd,
		}
		agentAt[agent.pane] = row
		table.insert(agents, row)
		if agent.state ~= "exited" then
			busyIn[agent.pane] = nil
		end
		if tabRow and file and titled[tab] then
			if tabRow.name == titled[tab] then
				cx.layout:name_tab(tab, nil)
				tabRow.name = nil
			end
			titled[tab] = nil
		end
	end
	-- Without the panes that name no file now: a chat resumed there later has to be told again.
	told = telling
	-- Tern lists an omp typed in a shell only once it runs.
	for key, entry in reopened do
		local pane = tonumber(key) :: number
		local tab = tabOf[pane]
		if tab and rowOf[tab] and not rowOf[tab].remote and not agentAt[pane] and os.time() - entry.at < START_S then
			local row = { pane = pane, tab = tab, state = "idle", file = entry.file }
			agentAt[pane] = row
			table.insert(agents, row)
			busyIn[pane] = nil
			starting = true
		end
	end
	for _, row in busyIn do
		row.busy = true
	end

	return {
		t = "live",
		lang = i18n.locale(),
		motion = lowerPref(cx, "reduce_motion") ~= "on",
		confirmClose = lowerPref(cx, "confirm_close"),
		focused = focused,
		focusedPane = here,
		active = active,
		tabs = tabs,
		agents = agents,
		tern = {
			theme = pref(cx, if lowerPref(cx, "theme") == "light" then "theme_light" else "theme_dark"),
			font = pref(cx, "ui_font") or "Geist",
			size = pref(cx, "ui_font_size") or pref(cx, "font_size"),
			width = pref(cx, "tabs_width"),
			hides = pref(cx, "tabs_autohide"),
		},
	},
		starting
end

-- "ctrl+alt+shift+c" as Tern's own menus write it.
local function spelled(chord: string): string
	local words = {}
	for word in string.gmatch(chord, "[^+]+") do
		table.insert(words, KEY_WORDS[word] or (string.upper(string.sub(word, 1, 1)) .. string.sub(word, 2)))
	end
	return table.concat(words, if MAC then "" else " ")
end

-- A chord that can type a character is named last: Ctrl+Alt is AltGr on many PC keyboards, on a Mac Option alone types.
local function chordRank(chord: string): number
	local types = if MAC
		then string.find(chord, "^alt%+")
		else string.find(chord, "^ctrl%+alt%+") and not string.find(chord, "shift", 1, true)
	return if types then 1 else 0
end

local SQLITE = "sqlite.tools.recent_"

-- The digit of Ctrl+1 to 9, which the user may also have spelled `ctrl+digit_1`.
local function digitOf(chord: string): number?
	local key = string.match(string.lower(chord), "^ctrl%+(.+)$")
	return tonumber(key and (string.match(key, "^digit_([1-9])$") or string.match(key, "^[1-9]$")))
end

local function readKeys(cx: WindowCx)
	local chords = {}
	for chord, actions in cx.actions:keys() do
		for _, action in actions do
			local name = KEYS_OF[action]
			if name then
				chords[name] = chords[name] or {}
				table.insert(chords[name], chord)
			end
		end
	end
	-- The list binds these two itself; the bundle cannot ask for the system.
	keys = { move = { spelled("alt+up"), spelled("alt+down") } }
	for name, list in chords do
		table.sort(list, function(a, b)
			local x, y = chordRank(a), chordRank(b)
			return if x == y then a < b else x < y
		end)
		keys[name] = {}
		for _, chord in list do
			table.insert(keys[name], spelled(chord))
		end
	end
end

local function backHow(): string?
	return keys.native and say("back_how", { keys = keys.native[1] })
end

local function look(cx: WindowCx)
	local side = lowerPref(cx, "tabs") == "vertical"
	if side ~= vertical then
		vertical = side
		tern.chrome.refresh()
	end
end

local schedule: (ms: number) -> ()

local function sendLive(cx: WindowCx, always: boolean)
	look(cx)
	if not child then
		return
	end
	local live, starting = readLive(cx)
	local line = tern.json.encode(live)
	if always or line ~= lastLive then
		lastLive = line
		write(line)
	end
	if starting then
		schedule(REPORT_MS)
	end
end

function schedule(ms: number)
	local at = tern.now() + ms
	if pending then
		if due <= at then
			return
		end
		pending:cancel()
	end
	due = at
	pending = tern.timer(ms, function(cx)
		pending = nil
		sendLive(cx :: WindowCx, false)
	end)
end

local function hideChats(): boolean
	if not mounted then
		return false
	end
	mounted = false
	tern.ui.unmount(MOUNT)
	tern.chrome.refresh()
	return true
end

local function showNative(cx: WindowCx, level: ToastLevel, why: string)
	if hideChats() and vertical then
		cx:toast(level, why, backHow())
	end
end

local function nextModel(): any
	local m = model or { rev = 0, status = "loading" }
	m.cue = cue
	m.keys = keys
	m.words = words
	return m
end

local function push()
	if mounted then
		-- Raises when the mount is gone and its `closed` has not arrived yet.
		pcall(tern.ui.update, MOUNT, nextModel())
	end
end

-- Tern has no event for settings, keys, tab names, colors, locks and order.
local function reread(cx: WindowCx?)
	tern.timer(REREAD_MS, reread)
	readKeys(cx :: WindowCx)
	if next(words.labels) == nil then
		readLabels(cx :: WindowCx)
	end
	local line = tern.json.encode({ keys, words.labels })
	if line ~= lastKeys then
		lastKeys = line
		push()
	end
	sendLive(cx :: WindowCx, true)
end

local onEvent: (ev: any, cx: WindowCx) -> ()

local function showChats()
	if mounted then
		return
	end
	-- The bundle acts when `cue.n` changes, so a new mount starts without one.
	cue = nil
	local ok, err = pcall(tern.ui.mount, MOUNT, {
		ui = "sidebar",
		slot = "sidebar.panel",
		model = nextModel(),
		event = function(ev, cx)
			onEvent(ev, cx)
		end,
		closed = function(reason, _, cx)
			mounted, broken = false, true
			tern.log.warn("sidebar closed:", reason)
			tern.chrome.refresh()
			if vertical then
				cx:toast("warning", say("stopped"), backHow())
			end
		end,
	})
	mounted, broken = ok, not ok
	if not ok then
		tern.log.warn("sidebar did not mount:", err)
	end
	tern.chrome.refresh()
end

local function onModel(m: any)
	model = m
	if fresh then
		fresh = false
		local native = chosen
		if native == nil then
			native = m.opts ~= nil and m.opts.native == true
		end
		if native then
			hideChats()
		elseif not broken then
			showChats()
		end
	end
	push()
end

local LATER = {} -- an op's result when it answers by itself

local function answer(id: number?, ok: boolean, value: any?)
	if id ~= nil then
		send({ t = "done", id = id, ok = ok, value = value })
	end
end

local function findTab(cx: WindowCx, id: number): TabInfo
	for _, tab in cx.session:tabs() do
		if tab.id == id then
			return tab
		end
	end
	error("gone", 0)
end

local function sessionOf(cx: WindowCx, tab: TabInfo): SessionInfo
	for _, session in cx.session:sessions() do
		if session.id == tab.session then
			return session
		end
	end
	error("gone", 0)
end

-- Focuses `pane` while it is in the tab, else the pane the tab was left on.
local function focusTab(cx: WindowCx, id: number, pane: number?)
	local tab = findTab(cx, id)
	if not sessionOf(cx, tab).current then
		cx.sessions:switch(tab.session)
	end
	cx.layout:focus(if pane and cx.session:tab_of(pane) == id then pane else tab.pane)
end

local EDITED: { [string]: boolean } = { file = true, notebook = true, database = true }

-- Whether a pane holds edits that are not saved. A failing read raises, so the tab stays open.
local function unsaved(cx: WindowCx, pane: PaneInfo): boolean
	if not EDITED[pane.kind or ""] then
		return false
	end
	local block = cx.session:read(pane.pane, { lines = 1 })
	return type(block) == "table" and block.dirty == true
end

-- One word of a command line for the shell Tern starts panes with (on Windows PowerShell unless the user picked one).
local function quote(word: string, shell: string): string
	local posix = tern.runtime.os ~= "windows"
		or string.find(shell, "bash", 1, true) ~= nil
		or string.find(shell, "zsh", 1, true) ~= nil
	if string.find(word, if posix then "^[%w_%-%.:/]+$" else "^[%w_%-%.:/\\]+$") then
		return word
	elseif posix then
		return "'" .. string.gsub(word, "'", "'\\''") .. "'"
	elseif string.find(shell, "cmd", 1, true) then
		return '"' .. word .. '"'
	end
	-- PowerShell takes five characters as a single quote; doubling keeps each one.
	return "'" .. string.gsub(string.gsub(word, "'", "''"), "\226\128[\152-\155]", "%0%0") .. "'"
end

local function pickFolder(cx: WindowCx, id: number?, start: string?)
	local title = say("pick_folder")
	cx:prompt({ value = start, placeholder = title, icon = "folder-open", action = title }):next(function(text, _, later)
		if text == nil then
			answer(id, true, tern.json.null)
			return
		end
		-- Explorer's "Copy as path" wraps the path in quotes.
		local path = string.match(text, '^%s*"?(.-)"?%s*$') or ""
		local absolute = string.find(path, "^%a:[\\/]") or string.find(path, "^[\\/]")
		if absolute and pcall(tern.fs.list, path) then
			answer(id, true, path)
		else
			local now = later :: WindowCx
			now:toast("warning", say("no_folder"), path)
			pickFolder(now, id, text)
		end
	end)
end

local TOAST: { [string]: ToastLevel } = { info = "info", warn = "warning", error = "error" }

-- What opens next starts on the shown session's machine; chats and omp live on this one.
local function toThisMachine(cx)
	if cx.hosts:current().kind ~= "local" then
		cx.hosts:switch("local")
	end
end

local ops: { [string]: (cx: WindowCx, d: any) -> any } = {
	focusTab = function(cx, d)
		focusTab(cx, d.tab, d.pane)
	end,
	open = function(cx, d)
		toThisMachine(cx)
		local shell, words = lowerPref(cx, "shell"), {}
		for i, word in d.argv do
			words[i] = quote(word, shell)
		end
		local name = d.title or i18n.t("ui." .. (d.label or "list.newChat"))
		local tab, err = cx.layout:tab({ cwd = d.cwd, name = name, launch = { command = table.concat(words, " ") } })
		if not tab then
			error(err or "not started", 0)
		end
		titled[tab] = name
		return tab
	end,
	closeTab = function(cx, d)
		local tab = findTab(cx, d.tab)
		-- cx.layout:close ignores the lock.
		if sessionOf(cx, tab).locked then
			cx:toast("info", say("locked"), say("locked_how"))
			error("locked", 0)
		end
		local panes = {}
		for _, pane in cx.session:panes() do
			if pane.tab == tab.id then
				-- Closing drops unsaved edits without a question, and so does Tern's close_tab for a file.
				if unsaved(cx, pane) then
					focusTab(cx, tab.id, pane.pane)
					cx:toast("warning", say("unsaved"), say("unsaved_how"))
					error("unsaved", 0)
				end
				table.insert(panes, pane.pane)
			end
		end
		for _, pane in panes do
			cx.layout:close(pane)
		end
	end,
	renameTab = function(cx, d)
		cx.layout:name_tab(findTab(cx, d.tab).id, if d.name ~= "" then d.name else nil)
		titled[d.tab] = nil
	end,
	colorTab = function(cx, d)
		cx.layout:color_tab(findTab(cx, d.tab).id, d.color)
	end,
	-- Tern locks sessions, not single tabs.
	lockTab = function(cx, d)
		local session = findTab(cx, d.tab).session
		if d.on then
			cx.sessions:lock(session)
		else
			cx.sessions:unlock(session)
		end
	end,
	arrange = function(cx, d)
		local home, groups = {}, {}
		for _, tab in cx.session:tabs() do
			home[tab.id] = tab.session
		end
		for _, id in d.tabs do
			local session = home[id]
			if session then
				groups[session] = groups[session] or {}
				table.insert(groups[session], { tab = id, blocks = {} })
			end
		end
		if next(groups) == nil then
			error("gone", 0)
		end
		for session, tabs in groups do
			local done, err = cx.layout:arrange({ session = session, tabs = tabs, rest = "keep" })
			if not done then
				error(err or "refused", 0)
			end
		end
	end,
	command = function(cx, d)
		if d.tab ~= nil then
			focusTab(cx, d.tab, d.pane)
		end
		cx:action(d.name)
	end,
	autohide = function(cx, d)
		cx.settings:set("tabs_autohide", d.on)
	end,
	-- Written to the user's own keys in Tern: a plugin's default may not share a chord with the SQLite view, whose
	-- action stays first there. What the user has put on a chord stays.
	digits = function(cx, d)
		local taken = {}
		for chord, actions in cx.settings:keybinds() do
			local n = digitOf(chord)
			if n then
				taken[n] = true
				local rest, ours = {}, false
				for _, action in if type(actions) == "table" then actions else { actions } do
					if action == ACTION .. "go" .. n then
						ours = true
					else
						table.insert(rest, action)
					end
				end
				if ours and not d.on then
					if #rest == 0 or #rest == 1 and rest[1] == SQLITE .. n then
						cx.settings:reset(chord)
					else
						cx.settings:bind(chord, rest)
					end
				end
			end
		end
		for n = 1, 9 do
			if d.on and not taken[n] then
				cx.settings:bind("ctrl+" .. n, { SQLITE .. n, ACTION .. "go" .. n })
			end
		end
		readKeys(cx)
		push()
	end,
	copy = function(cx, d)
		cx:copy(d.text)
	end,
	pickFolder = function(cx, d)
		pickFolder(cx, d.id, d.start)
		return LATER
	end,
	toast = function(cx, d)
		local args, sub = d.args or {}, nil
		if args.pct then
			args.p = percent(args.pct)
		end
		if args.reset then
			sub = say("limit.resets", { time = span(args.reset) })
		end
		args.project = args.project or i18n.t("ui.list.noProject")
		cx:toast(TOAST[d.level] or "info", say(d.key, args), sub)
	end,
	native = function(cx, d)
		chosen = d.on == true
		if chosen then
			showNative(cx, "info", say("native"))
		else
			showChats()
		end
	end,
}

local function perform(cx: WindowCx, d: any)
	local op = ops[d.op]
	if not op then
		answer(d.id, false)
		return
	end
	local ok, value = pcall(op, cx, d)
	if not ok then
		tern.log.warn(d.op, "failed:", value)
		answer(d.id, false)
	elseif value ~= LATER then
		answer(d.id, true, value)
	end
	schedule(SOON_MS)
end

local function onLine(line: string, cx: WindowCx?)
	local ok, message = pcall(tern.json.decode, line)
	if not ok or type(message) ~= "table" then
		return
	end
	if message.t == "model" and type(message.m) == "table" then
		onModel(message.m)
	elseif message.t == "do" then
		perform(cx :: WindowCx, message)
	end
end

local start: () -> ()

local function onExit(cx: WindowCx)
	child = nil
	local now, recent = tern.now(), {}
	for _, at in failures do
		if now - at < FAILURES_MS then
			table.insert(recent, at)
		end
	end
	table.insert(recent, now)
	failures = recent
	-- Each retry's first model brings our list back, so every further end has to hide it again.
	if #recent >= #RETRY_MS then
		showNative(cx, "warning", say("stopped"))
	end
	if RETRY_MS[#recent] then
		retry = tern.timer(RETRY_MS[#recent], start)
	end
end

function start()
	if retry then
		retry:cancel()
		retry = nil
	end
	if child then
		return
	end
	-- The data folder as working directory: Windows cannot replace a folder a process runs in.
	local ok, started = pcall(tern.process.spawn, { "node", tern.plugin.dir .. "/core/main.mjs" }, {
		cwd = tern.plugin.data,
		stdout = onLine,
		exit = function(result, cx)
			tern.log.warn("core ended with status", result.status)
			onExit(cx :: WindowCx)
		end,
	})
	if not ok then
		tern.log.warn("core did not start:", started)
		tern.timer(0, function(cx)
			onExit(cx :: WindowCx)
		end)
		return
	end
	child, fresh, lastLive = started, true, ""
	send({ t = "hello", data = tern.plugin.data, lang = i18n.locale() })
	if chosen ~= nil then
		act("native", if chosen then "1" else "0")
	end
	schedule(0)
end

-- Remembers the user's pick, tells the core and starts it again when it had given up.
local function choose(cx: WindowCx, native: boolean)
	chosen = native
	if native then
		showNative(cx, "info", say("native"))
	else
		showChats()
	end
	if child then
		act("native", if native then "1" else "0")
	elseif not native then
		failures = {}
		start()
	end
end

function onEvent(ev, cx)
	act(ev.ev, table.unpack(string.split(tostring(ev.value or ""), "\t")))
end

local function toPanel(name: string): (cx: WindowCx) -> ()
	return function(cx)
		if lowerPref(cx, "tabs") ~= "vertical" then
			cx:toast("info", say("side_only"))
			return
		end
		if not mounted then
			choose(cx, false)
		end
		-- That view closes the search, and the bundle may not send while it takes a model.
		if name == "bell" then
			act("search", "")
		end
		cues += 1
		cue = { n = cues, name = name }
		push()
	end
end

local function toCore(action: string, ...: string): (cx: WindowCx) -> ()
	local args = { ... }
	return function(cx)
		if not act(action, table.unpack(args)) then
			cx:toast("warning", say("core_down"), if mounted then nil else backHow())
		end
	end
end

local COMMANDS = {
	{ id = "next", icon = "bell", keys = { "ctrl+alt+j", "alt+shift+j" }, run = toCore("next") },
	{ id = "search", icon = "search", keys = { "ctrl+alt+k", "alt+shift+k" }, run = toPanel("search") },
	{ id = "attention", icon = "inbox", keys = { "ctrl+alt+b", "alt+shift+b" }, run = toPanel("bell") },
	{ id = "settings", icon = "sliders", keys = { "ctrl+alt+o", "alt+shift+o" }, run = toPanel("settings") },
	{ id = "new", icon = "plus", keys = { "ctrl+alt+n", "alt+shift+n" }, run = toCore("new", "", "") },
	{
		id = "native",
		icon = "swap",
		keys = { "ctrl+alt+l", "alt+shift+m" },
		run = function(cx: WindowCx)
			choose(cx, mounted)
		end,
	},
}

-- Asks in Tern's own picker where a new tab's chat goes. Typing filters on `label` alone, so that has the profile too.
-- One row is Tern's new tab: cx:command does not come back here.
local function askTab(cx: WindowCx): boolean
	local m = model
	if fresh or not (mounted and child and m and m.status == "ready" and m.opts.newTab) then
		return false
	elseif lowerPref(cx, "tabs") ~= "vertical" or cx.hosts:current().kind ~= "local" then
		return false
	end
	local chat = m.sel and m.chats[m.sel]
	local here = chat and chat.p or ""
	local none = { id = "", name = i18n.t("ui.list.noProject"), path = "~" }
	-- From the chat itself: m.projects has no hidden ones.
	local places = { if here == "" then none else { id = here, name = chat.pname } }
	for _, project in m.projects do
		if project.id == here then
			places[1] = project
		else
			table.insert(places, project)
		end
	end
	if here ~= "" then
		table.insert(places, none)
	end

	local items, others = {}, {}
	for _, profile in m.profiles do
		local main = profile.id == m.profile
		if main or profile.shown then
			for _, place in places do
				table.insert(if main then items else others, {
					label = place.name .. " · " .. profile.id,
					detail = place.path,
					group = "omp · " .. profile.id,
					icon = if place.id == "" then "home" else "folder",
					current = main and place.id == here,
					run = toCore("new", place.id, profile.id),
				})
			end
		end
	end
	local title = words.labels.new_tab
	table.insert(items, {
		label = say("other_kind"),
		group = title,
		icon = "plus",
		run = function(now: WindowCx)
			now:command("new_tab")
		end,
	})
	table.move(others, 1, #others, #items + 1, items)
	cx:pick({ items = items, placeholder = title, icon = "plus", action = i18n.t("ui.menu.open") }):next(function(item, _, now)
		if item then
			item.run(now)
		end
	end)
	return true
end

local function register()
	for _, command in COMMANDS do
		tern.command({
			id = command.id,
			title = i18n.t("win.cmd." .. command.id),
			icon = command.icon,
			keys = command.keys,
			run = command.run,
		})
	end
	for n = 1, 9 do
		tern.command({
			id = "go" .. n,
			title = i18n.t("win.cmd.go", { n = i18n.number(n) }),
			icon = "message",
			available = function()
				return false
			end,
			run = toCore("go", tostring(n)),
		})
	end
end

-- The way back while Tern's own list shows, in the widget bar's "Plugin segments".
tern.chrome.status(function()
	if mounted or not vertical then
		return nil
	end
	return { { text = say("back"), icon = "message", tone = "accent", command = ACTION .. "native" } }
end)

for _, name in
	{ "window_start", "focus", "tab_created", "tab_closed", "pane_created", "pane_closed", "agent_state", "session_ended" }
do
	tern.on(name, function()
		schedule(SOON_MS)
	end)
end
-- Programs can retitle themselves many times a second.
for _, name in { "title", "cwd", "command_started", "command_finished" } do
	tern.on(name, function()
		schedule(LATER_MS)
	end)
end
tern.on("agent_finished", function(ev, cx)
	local was = agentAt[ev.pane] -- a closed agent has already left the list
	sendLive(cx, false)
	local agent = agentAt[ev.pane] or was or {}
	send({ t = "finished", tab = agent.tab, file = agent.file, result = ev.result })
end)
tern.on("locale", function(_, cx)
	register()
	readWords()
	readLabels(cx :: WindowCx)
	push()
	tern.chrome.refresh()
	schedule(SOON_MS)
end)
-- At the end of its input the core saves what is pending and quits; a kill would lose the last change.
tern.on("unload", function()
	if child then
		child:close_stdin()
	end
end)

tern.override("new_tab", askTab)
register()
readWords()
showChats()
start()
tern.timer(SOON_MS, reread)
