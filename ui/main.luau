local kit = tern.kit

-- Tern stops a call that takes 50 ms, compiling included, so at start one timer call loads one module or draws one more
-- unit.
local STEPS = { "icons", "art", "fx", "peek", "foot", "card", "list" }
local UNITS = { "list", "card", "foot" }
local READY = #STEPS + #UNITS

-- Loaded when first opened.
local LATER = {
	{ state = "menu", name = "menu" },
	{ state = "page", name = "settings" },
	{ state = "dialog", name = "dialog" },
}

-- A model with status "loading" carries no lists; the units draw it like an empty one.
local EMPTY = {
	motion = true,
	profile = "default",
	tern = {},
	opts = {
		dense = false,
		age = true,
		tag = "diff",
		ask = true,
		subs = true,
		colors = true,
		limit = 5,
		chatSort = "recent",
		projSort = "manual",
		terms = true,
		gone = true,
		icons = false,
		bg = true,
		confirm = true,
		wake = true,
		newTab = true,
		native = false,
		fxAll = true,
		fxState = true,
		fxColor = true,
		fire = true,
		fireProj = true,
		fireBy = "pace",
		fireAt = "normal",
		ice = true,
		iceAt = "normal",
		warn = true,
		noticeAt = "bl",
		resume = false,
		peek = true,
		peekMore = false,
		peekSays = true,
		peekFx = "full",
		peekAt = "normal",
	},
	profiles = {},
	accounts = {},
	chats = {},
	pins = {},
	open = {},
	projects = {},
	loose = { ids = {}, more = 0 },
	missing = { ids = {}, more = 0, total = 0, open = false },
	snoozed = { ids = {}, total = 0, open = false },
	sections = { pin = { shut = false }, proj = { shut = false }, loose = { shut = false } },
	attention = { count = 0, groups = {} },
	frozen = 0,
	hidden = { chats = 0, projects = 0 },
}

local loaded: { [string]: any } = {}
local step = 0

local function load(name: string)
	loaded[name] = require(name)
end

local NIL = table.freeze({})
local ESCAPE = table.freeze({ escape = "back" })
-- What Escape closes, topmost first; search and the attention view come after these.
local ON_TOP = { "dialog", "menu", "page", "rename" }

local view = kit.view()
local heard: number? = nil

local c: any = {
	k = kit,
	NIL = NIL,
	s = { find = false, q = "", bell = false, opens = false, fx = {} },
}

function c.t(key: string, args: { [string]: any }?): string
	return tern.i18n.t("ui." .. key, args)
end

-- The window has Tern write the spans, digits and command names in its language; `words` holds them.
local function spell(minutes: number): (string, number)
	local words = c.m.words
	local i = #words.at
	while i > 1 and words.at[i] > minutes do
		i -= 1
	end
	return words.spans[i], minutes - words.at[i]
end

function c.time(minutes: number): string
	return (spell(minutes))
end

function c.num(n: number): string
	return (string.gsub(tostring(n), "%d", c.m.words.digits))
end

function c.pct(n: number): string
	local words = c.m.words
	return words.percent[1] .. c.num(n) .. words.percent[2]
end

function c.decimal(n: number, places: number): string
	local whole, part = string.match(string.format("%." .. places .. "f", n), "(%d+)%.(%d+)")
	return c.num(whole) .. c.m.words.point .. c.num(part)
end

-- With the smaller unit after the larger one.
function c.span(minutes: number): string
	local text, rest = spell(math.max(minutes, 1))
	return if rest >= 1 then text .. " " .. c.time(rest) else text
end

function c.icon(parent, key, name: string, class: string?)
	return kit.el(parent, key, "span", {
		class = if class then "oc-ico " .. class else "oc-ico",
		["aria-hidden"] = "true",
		svg = loaded.icons[name],
	})
end

function c.act(action: string, ...: any)
	local args = table.pack(...)
	for i = 1, args.n do
		local arg = args[i]
		args[i] = if arg == nil then "" else (string.gsub(tostring(arg), "[\t\r\n]+", " "))
	end
	c.ui.send("oc", action, table.concat(args, "\t", 1, args.n))
end

local function back()
	local s = c.s
	for _, name in ON_TOP do
		if s[name] ~= nil then
			c.set({ [name] = NIL })
			return
		end
	end
	if s.find then
		c.set({ find = false, q = "" })
		c.act("search", "")
	elseif s.bell then
		c.set({ bell = false })
	end
end

local function draw(root)
	local m, s = c.m, c.s
	if m.opts.native then
		if loaded.list then
			loaded.list.clear()
		end
		return
	end
	local class = "oc-root oc-at-" .. m.opts.noticeAt
	if m.opts.dense then
		class ..= " oc-dense"
	end
	if not (m.motion and m.opts.fxAll) then
		class ..= " oc-still"
	end
	if not (m.opts.fxAll and m.opts.fxState) then
		class ..= " oc-plain"
	end
	if m.words.rtl then
		class ..= " oc-rtl"
	end
	if step < READY then
		class ..= " oc-wait"
	end
	local shell = kit.el(root, "oc", "div", {
		class = class,
		role = "navigation",
		["aria-label"] = c.t("shell.chats"),
		-- Claimed only while something is open, so Escape keeps its meaning in Tern otherwise.
		keys = if s.dialog or s.menu or s.page or s.rename or s.find or s.bell then ESCAPE else nil,
		on = { shortcut = back },
	})
	for i, name in UNITS do
		if step < #STEPS + i then
			return
		end
		loaded[name].render(c, shell)
	end
	for _, unit in LATER do
		if s[unit.state] then
			if not loaded[unit.name] then
				load(unit.name)
			end
			loaded[unit.name].render(c, shell)
		end
	end
end

local function render()
	view.render(c.ui, "", nil, draw)
end

function c.set(patch: { [string]: any })
	for key, value in patch do
		if value == NIL then
			c.s[key] = nil
		else
			c.s[key] = value
		end
	end
	render()
end

local function obey(name: string)
	if name == "search" then
		if not c.s.find then
			c.set({ find = true })
			return
		end
		-- An open search gets the keyboard back only when its field is drawn anew. The second draw waits for the next
		-- call, since both may fill a batch of rows and a call has 50 ms.
		c.set({ find = false })
		c.ui.after(1, function(ui)
			c.ui = ui
			c.set({ find = true })
		end)
	elseif name == "settings" then
		c.set({ page = "look", menu = NIL })
	elseif name == "bell" then
		loaded.foot.toggleBell(c)
	end
end

local function show()
	loaded.fx.changed(c)
	render()
	local cue = c.m.cue
	if cue and cue.n ~= heard then
		heard = cue.n
		obey(cue.name)
	end
end

local function take(ui, model)
	local m = table.clone(model)
	for key, value in EMPTY do
		if m[key] == nil then
			m[key] = value
		end
	end
	c.ui, c.m = ui, m
end

local function advance(ui)
	c.ui = ui
	step += 1
	if step == READY then
		show()
		return
	end
	if step <= #STEPS then
		load(STEPS[step])
	else
		loaded.fx.changed(c)
		render()
	end
	ui.after(1, advance)
end

return {
	mount = function(ui, model)
		take(ui, model)
		-- A cue in the first model was given to an earlier mount.
		heard = c.m.cue and c.m.cue.n
		render()
		ui.after(1, advance)
	end,
	update = function(ui, model)
		local before = c.m
		take(ui, model)
		if step == READY then
			c.prev = before
			show()
		end
	end,
	event = function(ui, ev)
		c.ui = ui
		view.event(ui, ev)
	end,
	unmount = function()
		view.reset()
	end,
}
