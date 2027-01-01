local dialog = require("dialog")

local settings = {}

local PAGES = {
	{ id = "look", icon = "palette" },
	{ id = "list", icon = "list" },
	{ id = "state", icon = "bell" },
	{ id = "fx", icon = "sparkle" },
	{ id = "peek", icon = "message-square" },
	{ id = "prof", icon = "user" },
	{ id = "keys", icon = "keyboard" },
	{ id = "link", icon = "link-2" },
	{ id = "adv", icon = "wrench" },
}
local NAV_KEYS = table.freeze({ up = "up", down = "down" })
local CHOICE_KEYS = table.freeze({ left = "left", right = "right" })

-- The levels the core burns and freezes chats at, by `fireAt` and `iceAt`.
local HEAT = { early = { 5, 15, 30 }, normal = { 10, 25, 45 }, late = { 20, 40, 60 } }
local COLD = { early = { 30, 120, 480 }, normal = { 60, 360, 1440 }, late = { 180, 720, 2880 } }

-- { text, the list's own key } or { text, nil, name in `m.keys` }
local OURS = {
	{ "menu.key.next", nil, "next" },
	{ "menu.key.search", nil, "search" },
	{ "menu.key.bell", nil, "bell" },
	{ "list.newChat", nil, "new" },
	{ "list.settings", nil, "settings" },
	{ "menu.key.native", nil, "native" },
}
local IN_LIST = {
	{ "menu.key.walk", "↑ ↓" },
	{ "menu.key.open", "Enter" },
	{ "menu.key.rename", "F2" },
	{ "menu.key.move", nil, "move" },
	{ "menu.key.menu", "⇧ F10" },
	{ "menu.key.close", "Delete" },
	{ "menu.key.back", "Esc" },
}
-- Commands of Tern.
local IN_TERN = {
	{ "new_tab", nil, "tab" },
	{ "rename_tab", nil, "ternRename" },
	{ "copy_session_link", nil, "link" },
	{ "close_tab", nil, "close" },
}

local function cards(c, page, key: string)
	return c.k.el(page, key, "div", { class = "oc-cards" })
end

local function heading(c, page, key: string, text: string)
	c.k.el(page, key, "div", { class = "oc-pf-h", role = "heading", ["aria-level"] = "3", text = text })
end

local function row(c, card, key: string, title: string, hint: string?, off: boolean?)
	local k = c.k
	local node = k.el(card, key, "div", { class = if off then "oc-opt oc-off" else "oc-opt" })
	local text = k.el(node, "text", "div", { class = "oc-opt-t" })
	k.el(text, "title", "div", { text = title })
	if hint then
		k.el(text, "hint", "div", { class = "oc-opt-d", text = hint })
	end
	return node
end

local function switch(c, card, key: string, hint: string?, off: boolean?, args)
	local title = c.t("menu.opt." .. key, args)
	local node = row(c, card, key, title, hint, off)
	c.k.switch(node, "switch", { ["aria-label"] = title, disabled = off }, c.m.opts[key], function(_, on)
		c.act("opt", key, if on then 1 else 0)
	end)
end

-- One choice of a few; `values` are `{ value, label }`.
local function choice(c, card, key: string, hint: string?, values, off: boolean?)
	local k = c.k
	local title = c.t("menu.opt." .. key)
	local node = row(c, card, key, title, hint, off)
	local current = c.m.opts[key]
	local function pick(value)
		if value ~= current then
			c.act("opt", key, if type(value) == "boolean" then (if value then 1 else 0) else value)
		end
	end
	local group
	group = k.el(node, "seg", "div", {
		class = "oc-seg",
		role = "radiogroup",
		["aria-label"] = title,
		["aria-disabled"] = if off then "true" else nil,
		keys = CHOICE_KEYS,
		on = {
			shortcut = function(ui, ev)
				for i, value in values do
					if value[1] == current then
						local to = values[if ev.value == "right" then i + 1 else i - 1]
						if to and not off then
							pick(to[1])
							ui.focus(k.key(group, tostring(to[1])))
						end
						return
					end
				end
			end,
		},
	})
	for _, value in values do
		local on = value[1] == current
		k.el(group, tostring(value[1]), "button", {
			type = "button",
			class = if on then "oc-seg-b oc-on" else "oc-seg-b",
			role = "radio",
			["aria-checked"] = tostring(on),
			tabindex = if on then nil else "-1",
			disabled = off,
			text = value[2],
			on = {
				click = function()
					pick(value[1])
				end,
			},
		})
	end
end

local function button(c, card, key: string, title: string, hint: string?, label: string, run: () -> (), off: boolean?)
	local node = row(c, card, key, title, hint)
	c.k.el(node, "go", "button", {
		type = "button",
		class = "oc-btn",
		["aria-label"] = title .. ": " .. label,
		text = label,
		disabled = off,
		on = { click = run },
	})
end

local function leave(c, ...)
	local args = table.pack(...)
	return function()
		-- What opens next is Tern's, under this window.
		c.set({ page = c.NIL })
		c.act(table.unpack(args, 1, args.n))
	end
end

local FILL = {}

function FILL.look(c, page)
	local rows = cards(c, page, "rows")
	choice(c, rows, "dense", c.t("menu.opt.dense.text"), {
		{ false, c.t("menu.wide") },
		{ true, c.t("menu.narrow") },
	})
	choice(c, rows, "tag", c.t("menu.opt.tag.text"), {
		{ "diff", c.t("menu.tag.diff") },
		{ "always", c.t("menu.tag.always") },
		{ "off", c.t("menu.tag.off") },
	})
	switch(c, rows, "icons", c.t("menu.opt.icons.text"))
	switch(c, rows, "age")
	switch(c, rows, "colors", c.t("menu.opt.colors.text"))
	local lines = cards(c, page, "lines")
	switch(c, lines, "ask", c.t("menu.opt.ask.text"))
	switch(c, lines, "subs")
end

function FILL.list(c, page)
	local m = c.m
	local order = cards(c, page, "order")
	choice(c, order, "limit", nil, {
		{ 0, "0" },
		{ 3, "3" },
		{ 5, "5" },
		{ 10, "10" },
		{ -1, c.t("menu.all") },
	})
	local manual, recent, az =
		{ "manual", c.t("menu.sort.manual") }, { "recent", c.t("menu.sort.recent") }, { "az", c.t("menu.sort.az") }
	choice(c, order, "projSort", c.t("menu.sort.text"), { manual, recent, az })
	choice(c, order, "chatSort", c.t("menu.sort.text"), { recent, manual, az })

	local parts = cards(c, page, "parts")
	switch(c, parts, "terms")
	switch(c, parts, "gone")
	local sized = {}
	for _, name in { "pin", "proj", "loose" } do
		if m.sections[name].h then
			table.insert(sized, name)
		end
	end
	button(
		c,
		parts,
		"sizes",
		c.t("menu.opt.sizes"),
		c.t(if #sized > 0 then "menu.sizes.hand" else "menu.sizes.auto"),
		c.t("menu.sizes.go"),
		function()
			for _, name in sized do
				c.act("height", name, "")
			end
		end,
		#sized == 0
	)
	local chats, projects = m.hidden.chats, m.hidden.projects
	local none = chats + projects == 0
	button(
		c,
		parts,
		"hidden",
		c.t("menu.opt.hidden"),
		if none
			then c.t("menu.hidden.none")
			else c.t("menu.hidden.projects", { n = projects }) .. ", " .. c.t("menu.chats", { n = chats }),
		c.t("menu.hidden.go"),
		function()
			c.act("unhideAll")
		end,
		none
	)
end

function FILL.state(c, page)
	local card = cards(c, page, "all")
	switch(c, card, "bg", c.t("menu.opt.bg.text"))
	switch(c, card, "confirm")
	switch(c, card, "wake")
	switch(c, card, "newTab")
	switch(c, card, "warn", c.t("menu.opt.warn.text"), nil, { p = c.pct(90) })
	choice(c, card, "noticeAt", nil, {
		{ "bl", c.t("menu.corner.bl") },
		{ "tl", c.t("menu.corner.tl") },
		{ "br", c.t("menu.corner.br") },
		{ "tr", c.t("menu.corner.tr") },
	})
	switch(c, card, "resume", c.t("menu.opt.resume.text"))
end

local function levels(list, format: (n: number) -> string): string
	local out = {}
	for i, n in list do
		out[i] = format(n)
	end
	return table.concat(out, " · ")
end

function FILL.fx(c, page)
	local o = c.m.opts
	local off, noFire, noIce = not o.fxAll, not (o.fxAll and o.fire), not (o.fxAll and o.ice)
	local when = {
		{ "early", c.t("menu.at.early") },
		{ "normal", c.t("menu.at.normal") },
		{ "late", c.t("menu.at.late") },
	}
	switch(c, cards(c, page, "all"), "fxAll", c.t("menu.opt.fxAll.text"))
	local state = cards(c, page, "state")
	switch(c, state, "fxState", c.t("menu.opt.fxState.text"), off)
	switch(c, state, "fxColor", c.t("menu.opt.fxColor.text"), off)
	local fire = cards(c, page, "fire")
	switch(c, fire, "fire", c.t("menu.opt.fire.text"), off)
	switch(c, fire, "fireProj", c.t("menu.opt.fireProj.text"), noFire)
	choice(c, fire, "fireBy", c.t("menu.opt.fireBy." .. o.fireBy), {
		{ "pace", c.t("menu.by.pace") },
		{ "since", c.t("menu.by.since") },
	}, noFire)
	choice(c, fire, "fireAt", levels(HEAT[o.fireAt], c.pct), when, noFire)
	local ice = cards(c, page, "ice")
	switch(c, ice, "ice", c.t("menu.opt.ice.text"), off)
	choice(c, ice, "iceAt", levels(COLD[o.iceAt], c.time), when, noIce)
end

function FILL.peek(c, page)
	local o = c.m.opts
	local off = not o.peek
	switch(c, cards(c, page, "all"), "peek", c.t("menu.opt.peek.text"))
	local text = cards(c, page, "text")
	choice(c, text, "peekMore", c.t("menu.opt.peekMore.text"), {
		{ false, c.t("menu.peek.short") },
		{ true, c.t("menu.peek.more") },
	}, off)
	switch(c, text, "peekSays", c.t("menu.opt.peekSays.text"), off)
	local look = cards(c, page, "look")
	choice(c, look, "peekFx", c.t("menu.opt.peekFx.text"), {
		{ "full", c.t("menu.peek.full") },
		{ "calm", c.t("menu.peek.calm") },
		{ "off", c.t("menu.peek.off") },
	}, off or not o.fxAll)
	choice(c, look, "peekAt", nil, {
		{ "fast", c.t("menu.peek.fast") },
		{ "normal", c.t("menu.at.normal") },
		{ "slow", c.t("menu.peek.slow") },
	}, off)
end

function FILL.prof(c, page)
	local k, m = c.k, c.m
	local accounts = {}
	for _, acct in m.accounts do
		accounts[acct.id] = acct
	end
	local options = {}
	for _, profile in m.profiles do
		if profile.shown or profile.id == m.profile then
			table.insert(options, { id = profile.id, label = profile.id })
		end
	end
	local title = c.t("menu.opt.profile")
	local node = row(c, cards(c, page, "default"), "profile", title, c.t("menu.opt.profile.text"))
	k.select(node, "select", { ["aria-label"] = title }, options, m.profile, function(_, id)
		c.act("profile", id)
	end)

	heading(c, page, "shown", c.t("menu.shown"))
	local card = cards(c, page, "all")
	for _, profile in m.profiles do
		local hint = c.t("menu.chats", { n = profile.chats })
		local acct = accounts[profile.acct or ""]
		if acct then
			hint ..= " · " .. acct.name
			if acct.pct then
				hint ..= " " .. c.pct(acct.pct)
			end
		end
		local one = row(c, card, profile.id, profile.id, hint)
		local label = c.t("menu.shown") .. ": " .. profile.id
		k.switch(one, "switch", { ["aria-label"] = label }, profile.shown, function(_, on)
			c.act("showProfile", profile.id, if on then 1 else 0)
		end)
	end
end

function FILL.keys(c, page)
	local function chords(key: string, list, name)
		local card = cards(c, page, key)
		for i, entry in list do
			local node = row(c, card, tostring(i), name(entry[1]))
			local chosen = c.m.keys and c.m.keys[entry[3]]
			c.k.el(node, "keys", "span", {
				class = "oc-kbd",
				text = entry[2] or (if chosen then table.concat(chosen, " · ") else "—"),
			})
		end
	end
	chords("ours", OURS, c.t)
	local digits = c.t("menu.key.go")
	local node = row(c, cards(c, page, "digits"), "digits", digits, c.t("menu.key.go.text"))
	c.k.switch(node, "switch", { ["aria-label"] = digits }, c.m.keys ~= nil and c.m.keys.go ~= nil, function(_, on)
		c.act("digits", if on then 1 else 0)
	end)
	heading(c, page, "inList", c.t("menu.inList"))
	chords("list", IN_LIST, c.t)
	heading(c, page, "inTern", c.t("menu.inTern"))
	chords("tern", IN_TERN, function(id: string): string
		return c.m.words.labels[id] or id
	end)
	button(
		c,
		cards(c, page, "change"),
		"change",
		c.t("menu.key.change"),
		c.t("menu.key.change.text"),
		c.t("menu.key.change.go"),
		leave(c, "cmd", "settings")
	)
end

-- "catppuccin-latte" as Tern's settings name it.
local function named(id: string): string
	return (string.gsub(string.gsub(id, "[-_]", " "), "%f[%w]%l", string.upper))
end

function FILL.link(c, page)
	local m = c.m
	local tern = m.tern
	local card = cards(c, page, "all")
	local function linked(key: string, value: string, hint: string?)
		local node = row(c, card, key, c.t("menu.link." .. key), hint)
		local text = c.k.el(node, "value", "span", { class = "oc-lk" })
		c.k.el(text, "text", "span", { text = value })
		c.icon(text, "icon", "link-2")
	end
	linked("theme", if tern.theme then named(tern.theme) else "–")
	linked("font", (tern.font or "–") .. (if tern.size then ", " .. tern.size else ""))
	linked("lang", c.t("lang"))
	linked("motion", c.t(if m.motion then "menu.motion.on" else "menu.motion.off"))
	linked("width", if tern.width then tern.width .. " px" else "–")
	linked("tabs", "Tern", c.t("menu.link.tabs.text"))
	linked("omp", "omp")
	button(
		c,
		cards(c, page, "change"),
		"change",
		c.t("menu.link.change"),
		nil,
		c.t("menu.link.change.go"),
		leave(c, "cmd", "settings")
	)
end

function FILL.adv(c, page)
	local title = c.t("menu.opt.native")
	local node = row(c, cards(c, page, "all"), "native", title, c.t("menu.opt.native.text"))
	c.k.switch(node, "switch", { ["aria-label"] = title }, c.m.opts.native, function(_, on)
		leave(c, "native", if on then 1 else 0)()
	end)
end

local function nav(c, box, page: string): string
	local k = c.k
	local side = k.el(box, "nav", "div", { class = "oc-pf-nav" })
	local brand = k.el(side, "brand", "div", { class = "oc-pf-brand" })
	c.icon(k.el(brand, "mark", "span", { class = "oc-pf-mark" }), "icon", "sliders-horizontal")
	k.el(brand, "name", "span", { text = c.t("menu.sidebar") })
	local tabs
	tabs = k.el(side, "pages", "div", {
		class = "oc-pf-tabs",
		role = "tablist",
		["aria-orientation"] = "vertical",
		["aria-label"] = c.t("list.settings"),
		keys = NAV_KEYS,
		on = {
			shortcut = function(ui, ev)
				for i, entry in PAGES do
					if entry.id == page then
						local to = PAGES[(i - 1 + (if ev.value == "down" then 1 else -1)) % #PAGES + 1]
						c.set({ page = to.id })
						ui.focus(k.key(tabs, to.id))
						return
					end
				end
			end,
		},
	})
	for _, entry in PAGES do
		local on = entry.id == page
		local tab = k.el(tabs, entry.id, "button", {
			type = "button",
			class = if on then "oc-pf-nv oc-on" else "oc-pf-nv",
			role = "tab",
			["aria-selected"] = tostring(on),
			tabindex = if on then nil else "-1",
			on = {
				click = function()
					c.set({ page = entry.id })
				end,
			},
		})
		c.icon(tab, "icon", entry.icon)
		k.el(tab, "label", "span", { text = c.t("menu.page." .. entry.id) })
	end
	local reco = k.el(side, "reco", "button", {
		type = "button",
		class = "oc-btn",
		on = {
			click = function()
				c.act("reco")
			end,
		},
	})
	c.icon(reco, "icon", "rotate-ccw")
	k.el(reco, "label", "span", { text = c.t("menu.reco") })
	return k.key(tabs, page)
end

function settings.render(c, root)
	local page = c.s.page
	if not page then
		return
	end
	local k = c.k
	local function close()
		if c.s.page then
			c.set({ page = c.NIL })
		end
	end
	local props = { class = "oc-pf", role = "dialog", ["aria-label"] = c.t("list.settings") }
	dialog.modal(c, root, "settings", props, close, function(box)
		local focus = nav(c, box, page)
		-- Keyed by page, so each one starts at its top.
		local title = c.t("menu.page." .. page)
		local main = k.el(box, "page-" .. page, "div", { class = "oc-pf-main", role = "tabpanel", ["aria-label"] = title })
		k.el(main, "title", "div", { class = "oc-pf-t", role = "heading", ["aria-level"] = "2", text = title })
		FILL[page](c, main)
		local x = k.el(box, "close", "button", {
			type = "button",
			class = "oc-ib oc-pf-x",
			title = c.t("menu.shut"),
			["aria-label"] = c.t("menu.shut"),
			on = { click = close },
		})
		c.icon(x, "icon", "x")
		return focus
	end)
end

return settings
