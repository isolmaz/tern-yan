local fx = require("fx")

local menu = {}

local COLORS = { "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink" }
-- The keys in effect in Tern for one of its commands or ours; `move` has two, up and down.
local function chord(c, name: string, i: number?): string?
	local chosen = c.m.keys and c.m.keys[name]
	return chosen and chosen[i or 1]
end

local KEYS = table.freeze({ up = "up", down = "down", home = "home", ["end"] = "end", left = "left", right = "right" })
-- In a submenu ← and Escape go back to the row that opened it.
local SUB_KEYS = table.freeze({ up = "up", down = "down", home = "home", ["end"] = "end", left = "back", escape = "back" })

local DAY = 1440
-- How long the pointer rests on a row before its submenu opens, or another row's closes.
local AIM_MS = 160
local REFOCUS_MS = 30
-- The closed menu gives focus back to its opener before a field or window takes it.
local HANDOVER_MS = 20
local PICK_MS = 450
-- Where the color wave starts when no pointer opened the menu.
local WAVE_X = 14

local function close(c)
	if c.s.menu then
		c.set({ menu = c.NIL })
	end
end

local function pick(c, action: string, ...)
	local args = table.pack(...)
	return function()
		close(c)
		c.act(action, table.unpack(args, 1, args.n))
	end
end

local function follow(c, patch)
	return function()
		close(c)
		c.ui.after(HANDOVER_MS, function()
			c.set(patch)
		end)
	end
end

-- Shows submenu `sub` (nil: none); `into` moves focus into it.
local function show(c, sub: string?, into: boolean?)
	local s = table.clone(c.s.menu)
	s.sub, s.into = sub, into
	c.set({ menu = s })
end

local function aim(c, slot, sub: string?)
	if slot.timer then
		c.ui.cancel(slot.timer)
		slot.timer = nil
	end
	if c.s.menu and c.s.menu.sub ~= sub then
		slot.timer = c.ui.after(AIM_MS, function()
			slot.timer = nil
			if c.s.menu then
				show(c, sub)
			end
		end, slot.owner)
	end
end

-- Moves focus over `rows`, each a list of keys side by side (`at`: the one focused first).
local function steer(ui, rows, ev)
	local row, cell = 0, 1
	for i, cells in rows do
		local found = table.find(cells, ev.target)
		if found then
			row, cell = i, found
			break
		end
	end
	local step = ev.value
	if step == "left" or step == "right" then
		local to = row > 0 and rows[row][if step == "right" then cell + 1 else cell - 1]
		if to then
			ui.focus(to)
		end
		return
	end
	local to = row + 1
	if step == "home" or (step == "down" and row == #rows) then
		to = 1
	elseif step == "end" or (step == "up" and row <= 1) then
		to = #rows
	elseif step == "up" then
		to = row - 1
	end
	local cells = rows[to]
	if cells then
		ui.focus(cells[cells.at or 1])
	end
end

-- `list` = { c, box, rows, slot, name? (of a submenu), subs, lines, first? }.
-- A row for a command this Tern does not have has no label and stays out.
local function item(list, key: string, icon: string?, label: string?, opts)
	if not label then
		return
	end
	local c, k = list.c, list.c.k
	local open = opts.sub ~= nil and c.s.menu.sub == opts.sub
	local node = k.el(list.box, key, "button", {
		type = "button",
		class = if open then "oc-it oc-on" else "oc-it",
		role = if opts.checked == nil then "menuitem" else "menuitemradio",
		["aria-checked"] = if opts.checked == nil then nil else tostring(opts.checked),
		["aria-haspopup"] = if opts.sub then "menu" else nil,
		["aria-expanded"] = if opts.sub then tostring(open) else nil,
		disabled = opts.off,
		on = {
			click = if opts.sub
				then function()
					show(c, opts.sub, true)
				end
				else opts.run,
			pointerenter = function(ui, _, n)
				if not opts.off then
					ui.focus(n.key)
				end
				aim(c, list.slot, list.name or opts.sub)
			end,
		},
	})
	if opts.ring then
		fx.ring(c, node, "ring", opts.ring.pct, opts.ring.level or 0, 21)
	elseif icon then
		c.icon(node, "icon", icon)
	end
	k.el(node, "label", "span", { class = "oc-it-t", text = label })
	if opts.hint then
		k.el(node, "hint", "span", { class = "oc-it-k", text = opts.hint })
	end
	if opts.checked ~= nil then
		local mark = k.el(node, "mark", "span", { class = "oc-it-c" })
		if opts.checked then
			c.icon(mark, "icon", "check")
			list.first = node.key
		end
	end
	if opts.sub then
		c.icon(node, "more", "chevron-right", "oc-it-s")
		list.subs[opts.sub] = node.key
	end
	if not opts.off then
		table.insert(list.rows, { node.key })
	end
end

local function line(list)
	list.lines += 1
	list.c.k.el(list.box, "line-" .. list.lines, "div", { class = "oc-sep", role = "separator" })
end

local function caption(list, key: string, text: string)
	list.c.k.el(list.box, key, "div", { class = "oc-cap", text = text })
end

local function swatches(list, chat, x: number)
	local c, k, slot = list.c, list.c.k, list.slot
	local row = k.el(list.box, "color", "div", {
		class = "oc-it",
		role = "group",
		["aria-label"] = c.t("menu.color"),
		on = {
			pointerenter = function()
				aim(c, slot, nil)
			end,
		},
	})
	c.icon(row, "icon", "palette")
	k.el(row, "label", "span", { class = "oc-it-t", text = c.t("menu.color") })
	local box = k.el(row, "all", "span", { class = "oc-sws" })
	local cells: any = {}
	for i, name in COLORS do
		local on = chat.color == name
		local class = "oc-dot oc-dot-" .. name
		if on then
			class ..= " oc-on"
			cells.at = i
		end
		if slot.picked == name then
			class ..= " oc-just"
		end
		local dot = k.el(box, name, "button", {
			type = "button",
			class = class,
			role = "menuitemradio",
			["aria-checked"] = tostring(on),
			["aria-label"] = c.t("menu." .. name),
			title = c.t("menu." .. name),
			on = {
				click = function()
					local color = if on then "" else name
					slot.picked = name
					c.ui.after(PICK_MS, function()
						if slot.picked == name then
							slot.picked = nil
							c.set({})
						end
					end, slot.owner)
					fx.paint(c, chat.id, color, x)
					c.act("color", chat.id, color)
					c.set({})
				end,
			},
		})
		cells[i] = dot.key
	end
	table.insert(list.rows, cells)
end

-- Two units at most: "2h 10m".
-- One row per shown profile; with `current` they are a choice and that one is checked.
local function profiles(list, current: string?, run: (id: string) -> () -> ())
	local c = list.c
	local accounts = {}
	for _, acct in c.m.accounts do
		accounts[acct.id] = acct
	end
	for _, profile in c.m.profiles do
		if profile.shown or profile.id == current then
			local acct = accounts[profile.acct or ""] or {}
			item(list, "as-" .. profile.id, nil, profile.id, {
				ring = acct,
				hint = if acct.pct then c.pct(acct.pct) else nil,
				checked = if current then profile.id == current else nil,
				run = run(profile.id),
			})
		end
	end
end

local function defaults(list)
	local c = list.c
	caption(list, "default", c.t("menu.default"))
	profiles(list, c.m.profile, function(id)
		return pick(c, "profile", id)
	end)
end

-- An account's row as one sentence: the column heads are hidden from screen readers.
local function spoken(c, acct): string
	local said = { acct.name, table.concat(acct.profiles, ", ") }
	if not acct.pct then
		table.insert(said, c.t("menu.seen", { time = c.time(math.max(acct.seen, 1)) }))
		return table.concat(said, ", ")
	end
	table.insert(said, c.t("menu." .. acct.kind) .. " " .. c.pct(acct.pct))
	if acct.week and acct.kind ~= "week" then
		table.insert(said, c.t("menu.week") .. " " .. c.pct(acct.week))
	end
	if acct.reset then
		table.insert(said, c.t("menu.resets") .. " " .. c.span(acct.reset))
	end
	if acct.eta then
		table.insert(said, c.t("menu.full", { time = c.span(acct.eta) }))
	elseif acct.unused then
		table.insert(said, c.t("menu.unused", { p = c.pct(acct.unused) }))
	end
	return table.concat(said, ", ")
end

local function limits(list)
	local c, k = list.c, list.c.k
	if #c.m.accounts == 0 then
		return
	end
	local function cell(row, key: string, class: string?, text: string?)
		return k.el(row, key, "span", { class = class, text = text })
	end
	local head = k.el(list.box, "limits", "div", { class = "oc-acct oc-acct-h", ["aria-hidden"] = "true" })
	cell(head, "ring")
	cell(head, "name", nil, c.t("menu.account"))
	cell(head, "5h", "oc-num", c.t("menu.5h"))
	cell(head, "week", "oc-num", c.t("menu.week"))
	cell(head, "reset", "oc-num", c.t("menu.resets"))
	for i, acct in c.m.accounts do
		local row = k.el(list.box, "acct-" .. i, "div", {
			class = "oc-acct",
			role = "group",
			["aria-label"] = spoken(c, acct),
		})
		fx.ring(c, row, "ring", acct.pct, acct.level, 21)
		local name = cell(row, "name", "oc-acct-n")
		cell(name, "of", "oc-acct-t", acct.name)
		cell(name, "by", "oc-acct-s", table.concat(acct.profiles, ", "))
		if acct.pct then
			local use = if acct.level == 2 then "oc-num oc-hi" else "oc-num"
			local full = c.pct(acct.pct)
			if acct.kind == "month" then
				cell(row, "month", use .. " oc-two", c.t("menu.month") .. " " .. full)
			elseif acct.kind == "week" then
				cell(row, "5h", "oc-num", "–")
				cell(row, "week", use, full)
			else
				cell(row, "5h", use, full)
				cell(row, "week", "oc-num", if acct.week then c.pct(acct.week) else "–")
			end
			local reset = cell(row, "reset", "oc-num")
			cell(reset, "in", "oc-acct-r", if acct.reset then c.span(acct.reset) else "–")
			if acct.eta then
				local class = if acct.level == 2 then "oc-acct-s oc-hi" else "oc-acct-s oc-warm"
				cell(reset, "eta", class, c.t("menu.full", { time = c.span(acct.eta) }))
			elseif acct.unused then
				cell(reset, "unused", "oc-acct-s", c.t("menu.unused", { p = c.pct(acct.unused) }))
			end
		else
			cell(row, "seen", "oc-num oc-three", c.t("menu.seen", { time = c.time(math.max(acct.seen, 1)) }))
		end
	end
	line(list)
end

local KINDS = {}

function KINDS.chat(list, s)
	local c = list.c
	local chat = c.m.chats[s.id]
	local id, open = chat.id, chat.st ~= "closed"
	if not open then
		local ask = { dialog = { kind = "missing", id = id } }
		item(list, "open", "arrow-up-right", c.t("menu.open"), {
			run = if chat.missing then follow(c, ask) else pick(c, "open", id),
		})
	end
	item(list, "rename", "pencil", c.t("menu.rename"), { hint = "F2", run = follow(c, { rename = id }) })
	if open then
		if not chat.term then
			item(list, "link", "link", c.m.words.labels.copy_session_link, { hint = chord(c, "link"), run = pick(c, "copyLink", id) })
		end
		swatches(list, chat, s.x or WAVE_X)
		line(list)
		item(list, "limits", "cpu", c.t("menu.limits"), { run = pick(c, "native", 1) })
	end
	line(list)
	if chat.pin then
		item(list, "pin", "pin-off", c.t("menu.unpin"), { run = pick(c, "pin", id, 0, "") })
	else
		item(list, "pin", "pin", c.t("menu.pin"), { run = pick(c, "pin", id, 1, "") })
	end
	if not chat.term then
		if chat["until"] then
			item(list, "wake", "alarm-clock", c.t("menu.wake"), { run = pick(c, "snooze", id, 0) })
		else
			item(list, "snooze", "alarm-clock", c.t("menu.snooze"), { sub = "snooze" })
		end
		item(list, "resume", "hourglass", c.t("menu.resume"), { sub = "resume" })
		if not open then
			item(list, "path", "copy", c.t("menu.chatPath"), { run = pick(c, "copyPath", id) })
		end
		if not chat.hidden then
			item(list, "hide", "eye-off", c.t("menu.hide"), { run = pick(c, "hide", id) })
		end
	end
	if open then
		line(list)
		item(list, "tab", "plus", c.m.words.labels.new_tab, {
			hint = if c.m.opts.newTab then nil else chord(c, "tab"), -- the keys ask first, this row does not
			run = pick(c, "tab", id, "new"),
		})
		item(list, "move", "arrow-right", c.t("menu.move"), { sub = "move" })
		if chat.locked then
			item(list, "lock", "lock-open", c.t("menu.unlock"), { run = pick(c, "lock", id, 0) })
		else
			item(list, "lock", "lock", c.t("menu.lock"), { run = pick(c, "lock", id, 1) })
		end
		line(list)
		item(list, "close", "x", c.m.words.labels.close_tab, {
			hint = chord(c, "close"),
			run = if chat.ask then follow(c, { dialog = { kind = "close", id = id } }) else pick(c, "close", id),
		})
	end
end

local function place(m, id: string): number?
	for i, project in m.projects do
		if project.id == id then
			return i
		end
	end
	return nil
end

function KINDS.project(list, s)
	local c = list.c
	local all = c.m.projects
	local at = place(c.m, s.id) :: number
	local project = all[at]
	local id = project.id
	item(list, "new", "plus", c.t("list.newChat"), { hint = c.m.profile, run = pick(c, "new", id, "") })
	item(list, "with", "user", c.t("menu.with"), { sub = "with" })
	item(list, "resume", "hourglass", c.t("menu.resume"), { sub = "resume" })
	line(list)
	item(list, "up", "arrow-up", c.t("menu.up"), {
		hint = chord(c, "move", 1),
		off = at == 1,
		run = at > 1 and pick(c, "move", "project", id, all[at - 1].id) or nil,
	})
	item(list, "down", "arrow-down", c.t("menu.down"), {
		hint = chord(c, "move", 2),
		off = at == #all,
		run = pick(c, "move", "project", id, if all[at + 2] then all[at + 2].id else ""),
	})
	if project.open then
		item(list, "fold", "chevrons-down-up", c.t("menu.fold"), { run = pick(c, "fold", id, 0) })
	else
		item(list, "fold", "chevrons-up-down", c.t("menu.unfold"), { run = pick(c, "fold", id, 1) })
	end
	line(list)
	item(list, "path", "copy", c.t("menu.path"), { run = pick(c, "copyPath", id) })
	item(list, "hide", "eye-off", c.t("menu.hideProject"), { run = pick(c, "hideProject", id) })
end

function KINDS.plus(list, s)
	profiles(list, nil, function(id)
		return pick(list.c, "new", s.id or "", id)
	end)
end

function KINDS.profiles(list)
	defaults(list)
end

function KINDS.account(list)
	local c = list.c
	limits(list)
	defaults(list)
	line(list)
	if c.m.frozen > 0 then
		item(list, "frozen", "snowflake", c.t("menu.frozen", { n = c.num(c.m.frozen) }), {
			run = follow(c, { dialog = { kind = "closeFrozen" } }),
		})
	end
	local shown = 0
	for _, profile in c.m.profiles do
		shown += if profile.shown then 1 else 0
	end
	item(list, "spend", "chart-column", c.t("menu.spend"), {
		sub = if shown > 1 then "spend" else nil,
		run = pick(c, "spend", c.m.profile),
	})
	item(list, "settings", "sliders-horizontal", c.t("list.settings"), {
		hint = chord(c, "settings"),
		run = follow(c, { page = "look" }),
	})
	item(list, "tern", "settings", c.t("menu.tern"), { run = pick(c, "cmd", "settings") })
	item(list, "theme", "palette", c.m.words.labels.theme, { run = pick(c, "cmd", "theme") })
	item(list, "host", "server", c.m.words.labels.switch_host, { run = pick(c, "cmd", "host") })
	item(list, "updates", "download", c.m.words.labels.check_for_updates, { run = pick(c, "cmd", "updates") })
	item(list, "reload", "refresh-cw", c.m.words.labels.reload_plugins, { run = pick(c, "cmd", "reload") })
	item(list, "help", "circle-help", c.m.words.labels.help, { run = pick(c, "cmd", "help") })
end

local SUBS = {
	snooze = function(list, s)
		local c = list.c
		item(list, "hour", "alarm-clock", c.t("menu.hour"), { run = pick(c, "snooze", s.id, 60) })
		item(list, "hours", "alarm-clock", c.t("menu.hours"), { run = pick(c, "snooze", s.id, 180) })
		item(list, "day", "alarm-clock", c.t("menu.day"), { run = pick(c, "snooze", s.id, DAY) })
		item(list, "reply", "alarm-clock", c.t("menu.reply"), { run = pick(c, "snooze", s.id, -1) })
	end,
	move = function(list, s)
		local c = list.c
		local chat = c.m.chats[s.id]
		if chat and not chat.hidden and not chat["until"] then
			item(list, "up", "arrow-up", c.t("menu.up"), {
				hint = chord(c, "move", 1),
				run = pick(c, "tab", s.id, "move:up"),
			})
			item(list, "down", "arrow-down", c.t("menu.down"), {
				hint = chord(c, "move", 2),
				run = pick(c, "tab", s.id, "move:down"),
			})
		end
		item(list, "session", "layers", c.m.words.labels.move_pane_to_session, { run = pick(c, "tab", s.id, "move:session") })
		item(list, "window", "square", c.m.words.labels.move_tab_to_window, { run = pick(c, "tab", s.id, "move:window") })
	end,
	with = KINDS.plus,
	spend = function(list)
		profiles(list, nil, function(id)
			return pick(list.c, "spend", id)
		end)
	end,
	resume = function(list, s)
		local c = list.c
		local own = if s.kind == "chat" then c.m.chats[s.id].resume else c.m.projects[place(c.m, s.id) :: number].resume
		item(list, "same", nil, c.t("menu.resume.same"), { checked = own == nil, run = pick(c, "resumes", s.id, "") })
		item(list, "on", nil, c.t("menu.resume.on"), { checked = own == true, run = pick(c, "resumes", s.id, 1) })
		item(list, "off", nil, c.t("menu.resume.off"), { checked = own == false, run = pick(c, "resumes", s.id, 0) })
	end,
}

local function title(c, s): string?
	if s.kind == "chat" then
		local chat = c.m.chats[s.id]
		return chat and (chat.title or c.t("list.newChat"))
	elseif s.kind == "project" then
		local at = place(c.m, s.id)
		return at and c.m.projects[at].name
	elseif s.kind == "plus" then
		return c.t("menu.with")
	elseif s.kind == "profiles" then
		return c.t("menu.default")
	end
	return c.t("shell.account")
end

-- Presents `layer` once its rows exist: the kit's own `layer` prop goes out before them, and `focus` must name one.
local function present(c, layer, focus: string?, target: string, opts)
	local slot = c.k.slot(layer)
	if slot.shown then
		return
	end
	slot.shown = true
	local how = { focus = focus, trap = if opts.dismiss == false then "none" else nil }
	c.ui.layer(layer.key, "menu", how)
	c.ui.anchor(layer.key, target, opts)
	if focus then
		-- Tern hands focus back to the terminal after a click in the sidebar, so the layer takes it once more.
		c.ui.after(REFOCUS_MS, function(ui)
			ui.layer(layer.key, "menu", how)
		end, layer.key)
	end
end

local function begin(c, layer, slot, label: string, class: string, name: string?)
	local box = c.k.el(layer, "box", "div", { class = class, role = "menu", ["aria-label"] = label })
	return { c = c, box = box, rows = {}, slot = slot, name = name, subs = {}, lines = 0 }
end

function menu.render(c, root)
	local s = c.s.menu
	if not s then
		return
	end
	local k = c.k
	local label = title(c, s)
	if not label then
		-- Its chat or project is gone, and a pass may not start another one.
		c.ui.after(1, function()
			if c.s.menu == s then
				close(c)
			end
		end)
		return
	end

	-- Another target is another menu: it opens anew, with its own focus and animation.
	local layer = k.el(root, `menu {s.kind} {s.x} {s.y} {s.at} {s.id}`, "div", { keys = KEYS })
	local slot = k.slot(layer)
	slot.owner = layer.key
	local wide = s.kind == "account"
	local list = begin(c, layer, slot, label, if wide then "oc-pop oc-lim" else "oc-pop")
	KINDS[s.kind](list, s)
	k.on(layer, "dismiss", function()
		close(c)
	end)
	k.on(layer, "shortcut", function(ui, ev)
		for name, key in list.subs do
			if ev.value == "right" and ev.target == key then
				show(c, name, true)
				return
			end
		end
		steer(ui, list.rows, ev)
	end)
	local focus = list.first or (list.rows[1] and list.rows[1][1])
	if wide then
		-- Its button alone, so a press on the rest of the foot counts as outside.
		present(c, layer, focus, k.key(root, "foot") .. "/who", { side = "above", gap = 16, margin = 8, offset = { -38, 0 } })
	else
		present(c, layer, focus, s.at or root.key, {
			side = "below",
			gap = if s.x then 0 else 4,
			margin = 8,
			point = if s.x then { s.x, s.y } else nil,
		})
	end

	local opener = s.sub and list.subs[s.sub]
	if not opener then
		return
	end
	local side = k.el(layer, "sub-" .. s.sub, "div", { keys = SUB_KEYS })
	local sub = begin(c, side, slot, c.t("menu." .. s.sub), "oc-pop oc-sub", s.sub)
	SUBS[s.sub](sub, s)
	k.on(side, "pointerenter", function()
		aim(c, slot, s.sub)
	end)
	k.on(side, "shortcut", function(ui, ev)
		if ev.value == "back" then
			show(c, nil)
			ui.focus(opener)
		else
			steer(ui, sub.rows, ev)
		end
	end)
	local first = sub.rows[1] and sub.rows[1][1]
	present(c, side, if s.into then first else nil, opener, {
		side = "right",
		gap = 2,
		margin = 8,
		offset = { 0, -5 },
		dismiss = false,
	})
	if s.into and k.slot(side).into ~= true then
		k.slot(side).into = true
		c.ui.focus(first)
	end
end

return menu
