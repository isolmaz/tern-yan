local fx = require("fx")
local peek = require("peek")

local kit = tern.kit

local LIVE = table.freeze({ work = true, wait = true, err = true, done = true, bg = true })
-- What a folded project counts, as the chats `fx.glyph` draws the marks of.
local SUMMARY = table.freeze({
	table.freeze({ id = "", st = "wait" }),
	table.freeze({ id = "", st = "err" }),
	table.freeze({ id = "", st = "done" }),
	table.freeze({ id = "", st = "work" }),
})

local TAB_ICON = table.freeze({ git = "git-branch", file = "file", files = "folder", browser = "globe" })

local FLIP = table.freeze({ flip = 260, exit = 140 })
local GLIDE = table.freeze({ flip = 380, bounce = 0.2 })
local GLIDE_MS = 420
-- A closing menu gives the focus back to its opener first.
local NOTE_MS = 2600
local DRAG_PX = 5

-- Sizes in list.css; the UI cannot measure what it drew.
local ROW, TALL, HEAD, FRAME, CUT = 32, 50, 30, 40, 9
local DENSE_ROW, DENSE_TALL = 26, 43
local MIN_PANE = 70
-- Tern stops a call that takes 50 ms, so one pass fills this many changed rows and the next passes fill the rest.
local BATCH = 50
-- Tern also caps what a bundle keeps on screen: about 300 rows with nothing else open.
local MAX_ROWS = 180
-- What projects may take of it, so that "No project" keeps some.
local MAX_PROJECT_ROWS = 130

-- The context of the last pass. It is one table for the instance's life, so handlers read it when they run.
local c: any
-- The node that scopes every row, group and pane of the shown view.
local panes: any

local view: string? = nil
local swapped = false
local moves: any = nil
local stamp = ""

-- What the user just did, shown until the next model answers it.
local pending: any = { orders = {} }
local seen: any = nil

local over, pick, frozen, waiting = false, false, false, false
local held: { [string]: { string } } = {}
local holding: { [string]: { string } } = {}
local shownSel: string? = nil
local shown: { [string]: boolean }? = nil
local drawing: { [string]: boolean } = {}

local gliding: number? = nil
local sizing: any = nil
local pressY = 0
local guess = { pin = 0, proj = 0 }
local note: string? = nil

local finding: string? = nil
local renaming: string? = nil
local draft = ""

-- What the last pass drew, by node key.
local chatOf: { [string]: string } = {}
local headOf: { [string]: any } = {}
local groupOf: { [string]: string } = {}
local zones: { [string]: any } = {}
-- What each row on screen was filled from.
local filled: { [string]: string } = {}
local filling: { [string]: string } = {}
local room, behind, catching = 0, false, false
local projectIds: { string } = {}
-- The rows from top to bottom; `at` holds a row's place, or for a pane or group the number of rows above it.
local stops: { string } = {}
local at: { [string]: number } = {}
-- The rows with two lines.
local tall: { [string]: boolean } = {}

local tokens: { [string]: string } = {}
local tokenCount = 0

-- A short stable name for a project: its path is too long for a node key and may hold spaces, which end a drop prefix.
local function token(id: string): string
	local name = tokens[id]
	if name == nil then
		tokenCount += 1
		name = "p" .. tokenCount
		tokens[id] = name
	end
	return name
end

-- ---------------------------------------------------------------- order

local function same(a: { string }, b: { string }): boolean
	if #a ~= #b then
		return false
	end
	for i, id in a do
		if b[i] ~= id then
			return false
		end
	end
	return true
end

-- `ids` with `id` moved in front of `before`, or to the end.
local function put(ids: { string }, id: string, before: string): { string }
	local out = {}
	for _, other in ids do
		if other == before then
			table.insert(out, id)
		end
		if other ~= id then
			table.insert(out, other)
		end
	end
	if not table.find(out, id) then
		table.insert(out, id)
	end
	return out
end

-- The members of `ids` in the order of `was`; a new one goes after the one it follows in `ids`.
local function merge(was: { string }, ids: { string }): { string }
	local out, wanted, placed = {}, {}, {}
	for _, id in ids do
		wanted[id] = true
	end
	for _, id in was do
		if wanted[id] then
			placed[id] = true
			table.insert(out, id)
		end
	end
	for i, id in ids do
		if not placed[id] then
			local after = if i == 1 then 0 else table.find(out, ids[i - 1]) :: number
			table.insert(out, after + 1, id)
		end
	end
	return out
end

-- The order to draw: the model's, unless the pointer rests on the list or a drop still waits for its answer.
local function settle(key: string, ids: { string }): { string }
	local was = pending.orders[key] or (frozen and held[key])
	if was then
		local order = merge(was, ids)
		if not same(order, ids) then
			waiting = true
		end
		ids = order
	end
	holding[key] = ids
	return ids
end

-- ---------------------------------------------------------------- handlers

-- The key of the pane, group or row that holds node `target`.
local function holder(target: string): string
	return panes.prefix .. (string.match(target, "^[^/]+", #panes.prefix + 1) or "")
end

-- The part of `node` the event hit, "" for the node itself.
local function part(ev, node): string
	return string.match(ev.target, "^[^/]+", #node.key + 2) or ""
end

local function rowKey(id: string): string
	return kit.key(panes, "c:" .. id)
end

-- Puts the caret in `field`. A bundle may not take focus from a terminal by `ui.focus`; opening a layer may.
local function enter(box: string, field: string)
	c.ui.layer(box, "popover", { trap = "none", focus = field })
end

local function goTo(key: string)
	c.ui.focus(key)
	c.ui.scroll_into_view(key, "nearest")
end

-- The selection's fill glides only right after a selection: at other times it moves inside a row that glides itself.
local function glide()
	if gliding then
		c.ui.cancel(gliding)
	end
	gliding = c.ui.after(GLIDE_MS, function()
		gliding = nil
	end)
end

local DOUBLE_MS = 500
local opened: string? = nil

local function openChat(id: string)
	local chat = c.m.chats[id]
	if chat.missing and not chat.tab then
		c.set({ dialog = { kind = "missing", id = id } })
		return
	end
	c.act("open", id)
	if c.m.sel ~= id then
		pick = true
		glide()
		c.set({})
	end
end

local function closeChat(id: string)
	local chat = c.m.chats[id]
	if not chat.tab then
		return
	end
	if chat.ask then
		c.set({ dialog = { kind = "close", id = id } })
	else
		c.act("close", id)
	end
end

local function startRename(id: string)
	c.set({ rename = id, menu = c.NIL })
end

local function endRename(save: boolean, refocus: boolean)
	local id = c.s.rename
	if not id then
		return
	end
	local title = string.match(draft, "^%s*(.-)%s*$") :: string
	local chat = c.m.chats[id]
	if save and chat and title ~= "" and title ~= chat.title then
		pending.id, pending.title = id, title
		c.act("rename", id, title)
	end
	c.set({ rename = c.NIL })
	if refocus then
		c.ui.focus(rowKey(id))
	end
end

local NAME_KEYS = table.freeze({ enter = "save", escape = "cancel" })
local NAME_ON = table.freeze({
	input = function(_, ev)
		draft = ev.value
	end,
	shortcut = function(_, ev)
		endRename(ev.value == "save", true)
	end,
	blur = function()
		endRename(true, false)
	end,
})

local ROW_ON = table.freeze({
	pointerenter = function(_, ev, node)
		peek.enter(c, chatOf[node.key], ev)
	end,
	pointerleave = function(_, _, node)
		peek.leave(chatOf[node.key])
	end,
	click = function(_, ev, node)
		-- The second click of a double-click: the row may already be another chat's.
		if ev.clicks > 1 then
			return
		end
		local id, what = chatOf[node.key], part(ev, node)
		if what == "menu" then
			-- The button hides once the pointer leaves the row, so the menu hangs on the row.
			c.set({ menu = { kind = "chat", id = id, at = node.key, x = ev.x, y = ev.y } })
		elseif what == "close" then
			closeChat(id)
		elseif what ~= "name" and (not opened or opened == id) then
			-- A chat that opens moves up, so the second half of a double click lands on the row that took its place.
			if not opened and not c.m.chats[id].tab then
				opened = id
				c.ui.after(DOUBLE_MS, function()
					opened = nil
				end)
			end
			openChat(id)
		end
	end,
	dblclick = function(_, ev, node)
		local what = part(ev, node)
		if what ~= "menu" and what ~= "close" and what ~= "name" then
			startRename(chatOf[node.key])
		end
	end,
	contextmenu = function(_, ev, node)
		c.set({ menu = { kind = "chat", id = chatOf[node.key], at = node.key, x = ev.x, y = ev.y } })
	end,
})

local function moveChat(list, id: string, before: string)
	local pinned = c.m.chats[id].pin == true
	local order = put(list.ids, id, before)
	if pinned == list.pins and same(order, list.ids) then
		return
	end
	pending.orders[list.key] = order
	if list.pins then
		c.act("pin", id, 1, before)
	else
		if pinned then
			c.act("pin", id, 0, "")
		end
		if #list.ids > 0 then
			c.act("move", "chat", id, before)
		end
	end
	c.set({})
end

local function moveProject(id: string, before: string)
	local order = put(projectIds, id, before)
	if same(order, projectIds) then
		return
	end
	pending.orders["#projects"] = order
	c.act("move", "project", id, before)
	c.set({})
end

-- One step up or down among `ids`: the id to land in front of, nil at the edge.
local function neighbor(ids: { string }, id: string, value: string): string?
	local i = table.find(ids, id) :: number
	if value == "up" then
		return ids[i - 1]
	end
	return if i < #ids then ids[i + 2] or "" else nil
end

local function onRowKey(_, ev, node)
	local key = holder(ev.target)
	local id, what = chatOf[key], ev.value
	if not id or c.s.rename == id then
		return
	end
	if what == "open" then
		openChat(id)
	elseif what == "rename" then
		startRename(id)
	elseif what == "close" then
		closeChat(id)
	elseif what == "menu" then
		c.set({ menu = { kind = "chat", id = id, at = key } })
	else
		local list = zones[node.key].list
		local before = neighbor(list.ids, id, what)
		if before then
			moveChat(list, id, before)
		end
	end
end

-- A chat's payload is "c<home>:<id>", where the home is its project's token, "l" for no project, or "x" for a chat
-- that has no place to be sorted in. Zones take the homes they accept; the whole column takes what is left.
local function onDropChat(_, ev, node)
	local home, id, before = string.match(ev.value, "^c(%w+):(.-)\t%d+\t(.*)$")
	local chat = id and c.m.chats[id]
	local zone = zones[node.key]
	if not (chat and zone) then
		return
	end
	local list = zone.list
	if list then
		if zone.at == "row" then
			before = chatOf[before] or ""
		else
			before = if zone.at == "top" then list.ids[1] or "" else ""
		end
		moveChat(list, id, before)
	elseif chat.pin then
		c.act("pin", id, 0, "")
	elseif home ~= "x" then
		local text = c.t("list.refused")
		note = text
		c.ui.after(NOTE_MS, function()
			if note == text then
				note = nil
				c.set({})
			end
		end)
		c.set({})
	end
end

local ROW_KEYS = table.freeze({
	enter = "open",
	space = "open",
	f2 = "rename",
	delete = "close",
	["shift+f10"] = "menu",
})
local ORDER_KEYS = table.freeze({ ["alt+up"] = "up", ["alt+down"] = "down" })
local ROW_ORDER_KEYS = table.clone(ROW_KEYS)
for chord, action in ORDER_KEYS do
	ROW_ORDER_KEYS[chord] = action
end
table.freeze(ROW_ORDER_KEYS)

local ROWS_ON = table.freeze({ shortcut = onRowKey })
local ROWS_ZONE_ON = table.freeze({ shortcut = onRowKey, drop = onDropChat })
local ZONE_ON = table.freeze({ drop = onDropChat })

local function onHeadClick(_, ev, node)
	local head, what = headOf[node.key], part(ev, node)
	if what == "fold" then
		c.act("fold", head.key, if head.open then 0 else 1)
	elseif what == "menu" then
		c.set({ menu = { kind = "project", id = head.key, at = node.key, x = ev.x, y = ev.y } })
	elseif what == "plus" then
		c.act("new", head.key, "")
	end
end

local HEAD_ON = table.freeze({ click = onHeadClick })
local PROJECT_ON = table.freeze({
	click = onHeadClick,
	contextmenu = function(_, ev, node)
		local kind = if part(ev, node) == "plus" then "plus" else "project"
		c.set({ menu = { kind = kind, id = headOf[node.key].key, at = node.key, x = ev.x, y = ev.y } })
	end,
	shortcut = function(_, ev, node)
		local id = headOf[node.key].key
		local before = neighbor(projectIds, id, ev.value)
		if before then
			moveProject(id, before)
		end
	end,
	drop = onDropChat,
})

local GROUPS_ON = table.freeze({
	drop = function(_, ev)
		local id, before = string.match(ev.value, "^g:(.-)\t%d+\t(.*)$")
		if id and table.find(projectIds, id) then
			moveProject(id, groupOf[before] or "")
		end
	end,
})

local function onArrow(_, ev)
	local key = holder(ev.target)
	local i = at[key]
	if not i or c.s.rename and chatOf[key] == c.s.rename then
		return
	end
	if ev.value == "down" then
		i += 1
	elseif stops[i] == key then
		i -= 1
	end
	if stops[i] then
		goTo(stops[i])
	elseif i < 1 and finding then
		c.ui.focus(finding)
	end
end

local function endSizing(keep: boolean)
	local done = sizing
	sizing = nil
	if keep and done.h then
		pending.size, pending.h = done.id, done.h
		c.act("height", done.id, done.h)
	end
	c.set({})
end

local PANES_KEYS = table.freeze({ up = "up", down = "down" })
local PANES_ON = {
	shortcut = onArrow,
	pointerenter = function()
		over = true
	end,
	pointerleave = function()
		over, pick = false, false
		peek.done()
		if sizing then
			endSizing(true)
		elseif waiting then
			c.set({})
		end
	end,
	pointerdown = function(_, ev)
		pressY = ev.y
		peek.hide()
	end,
	wheel = function()
		peek.hide()
	end,
}
local ALL_ON = table.clone(PANES_ON)
ALL_ON.drop = onDropChat
-- Bound to the whole column: a fast pointer leaves the divider before the divider follows it.
local SIZING_ON = table.clone(ALL_ON)
SIZING_ON.pointermove = function(_, ev)
	if sizing then
		-- `sizing.y` and `pressY` are one point, seen from the pane's and from the column's corner.
		local h = math.max(MIN_PANE, math.round(ev.y - pressY + sizing.y + CUT / 2))
		if h ~= sizing.h and (sizing.h or ev.y ~= pressY) then
			sizing.h = h
			c.set({})
		end
	end
end
SIZING_ON.pointerup = function()
	if sizing then
		endSizing(true)
	end
end
SIZING_ON.pointercancel = function()
	if sizing then
		endSizing(false)
	end
end
table.freeze(PANES_ON)
table.freeze(ALL_ON)
table.freeze(SIZING_ON)

local function sizesFrom(id: string)
	return table.freeze({
		pointerdown = function(_, ev, node)
			if ev.button == "primary" and ev.target == kit.key(node, "cut") then
				sizing = { id = id, y = ev.y }
				c.set({})
			end
		end,
	})
end

local SIZES = table.freeze({ pin = sizesFrom("pin"), proj = sizesFrom("proj") })

local CUT_KEYS = table.freeze({ up = "up", down = "down", enter = "auto" })

local function cutHandlers(id: string)
	return table.freeze({
		dblclick = function()
			c.act("height", id, "")
		end,
		shortcut = function(_, ev)
			if ev.value == "auto" then
				c.act("height", id, "")
				return
			end
			local h = (c.m.sections[id].h or guess[id]) + (if ev.value == "down" then 12 else -12)
			c.act("height", id, math.max(MIN_PANE, h))
		end,
	})
end

local CUT_ON = table.freeze({ pin = cutHandlers("pin"), proj = cutHandlers("proj") })

-- ---------------------------------------------------------------- rows

-- Whether the chat's state puts something on the second line. The dense view saves that line, but a pinned row has it
-- anyway.
local function speaks(chat): boolean
	local st, opts, s = chat.st, c.m.opts, c.s
	local brief = opts.dense and not chat.pin
	if st == "work" then
		if chat.resumeIn then
			return true
		end
		return opts.subs and not brief and (chat.subs or 0) > 0
	end
	if st == "err" and not chat.line then
		return true
	end
	if not LIVE[st] or not chat.line then
		return false
	end
	if st == "wait" then
		-- The need card shows this chat's question, except in the views that hide the card.
		return opts.ask and (chat.id ~= c.m.need or s.bell or s.q ~= "")
	end
	return st == "err" or not brief
end

local function ageOf(chat, asleep: boolean?): string?
	if asleep then
		local left = chat["until"]
		return if left == -1 then c.t("list.onReply") else c.t("list.in", { time = c.time(left) })
	end
	local st = chat.st
	if not c.m.opts.age or chat.term or chat.cold then
		return nil
	end
	if LIVE[st] and (chat.hot or (st ~= "done" and st ~= "err")) then
		return nil
	end
	return c.time(chat.age)
end

-- `look` is shared by a list's rows: `where` shows the project's name, `drag` lifts them, `asleep` draws snoozed chats,
-- `pill` names the scroller the selection's fill glides in.
local function drawRow(parent, id: string, look)
	local m = c.m
	local opts, chat = m.opts, m.chats[id]
	if look.asleep then
		chat = table.clone(chat)
		chat.st = "closed"
		chat.subs, chat.line, chat.hot, chat.cold = nil, nil, nil, nil
	end
	local st, live = chat.st, LIVE[chat.st]
	local sel, naming = m.sel == id, c.s.rename == id
	local title = if pending.id == id then pending.title else chat.title or c.t("list.newChat")
	local where = if look.where
		then chat.pname or c.t(if chat.missing then "list.missing" else "list.noProject")
		else nil
	local says = speaks(chat)
	local tag = if look.beside
		then chat.pname
		elseif not chat.term and (opts.tag == "always" or (opts.tag == "diff" and chat.prof ~= m.profile)) then chat.prof
		else nil
	local when = if look.beside then nil else ageOf(chat, look.asleep)

	local class = "oc-row " .. fx.rowClass(c, chat)
	if sel then
		class ..= " oc-on"
	end
	if st == "closed" then
		class ..= " oc-closed"
	elseif st == "wait" or st == "done" then
		class ..= " oc-strong"
	end
	if says or where then
		class ..= " oc-two"
	end
	if chat.pin then
		class ..= " oc-pin"
	end
	if opts.icons then
		class ..= " oc-iconed"
	end

	local status = if live then c.t("list." .. st) else nil
	local label = title
	if status then
		label ..= ", " .. status
	end
	if where then
		label ..= ", " .. where
	elseif look.beside and tag then
		label ..= ", " .. tag
	end
	local drag = nil
	if look.drag then
		local home = if look.asleep or chat.missing then "x" elseif chat.p then token(chat.p) else "l"
		drag = { payload = "c" .. home .. ":" .. id, threshold = DRAG_PX }
	end

	drawing[id] = true
	local node = kit.place(panes, "c:" .. id, parent, "div", {
		class = if shown and not shown[id] then class .. " oc-born" else class,
		role = "button",
		tabindex = "0",
		-- The hover card shows the whole title.
		title = if opts.peek and not chat.term then nil else title,
		["aria-label"] = label,
		["aria-current"] = sel,
		drag = drag,
		motion = moves,
		on = ROW_ON,
	})
	chatOf[node.key] = id
	table.insert(stops, node.key)
	at[node.key] = #stops
	tall[node.key] = says or where ~= nil

	local dep = table.concat({
		stamp,
		class,
		chat.icon or chat.what or "",
		title,
		where or "",
		if says then "says" else "",
		tag or "",
		when or "",
		if chat.cold then chat.age else "",
		chat.color or "",
		chat.use or "",
		chat.subs or "",
		chat.resumeIn or "",
		if chat.line then chat.line.k .. chat.line.s else "",
		if chat.tab then "tab" else "",
		if naming then "naming" else "",
		if sel and gliding then "gliding" else "",
	}, "\1")
	if room == 0 and filled[node.key] ~= dep then
		-- The row keeps what it shows; a new one stays empty until its turn.
		behind, dep = true, filled[node.key] or ""
	end
	filling[node.key] = dep
	if kit.memo(node, dep) or dep == "" then
		return
	end
	room = math.max(room - 1, 0)

	fx.row(c, node, chat)
	if sel then
		kit.place(panes, "pill:" .. look.pill, node, "i", {
			class = "oc-pill",
			motion = if moves and gliding then GLIDE else nil,
		})
	end
	if chat.tab then
		kit.el(node, "mark", "i", { class = "oc-mark" })
	end

	if opts.icons then
		local icon = kit.el(node, "icon", "span", { class = "oc-topic", text = chat.icon, ["aria-hidden"] = "true" })
		if chat.term and not chat.icon then
			c.icon(icon, "mark", TAB_ICON[chat.what] or "terminal")
		end
	end
	local body = kit.el(node, "body", "span", { class = "oc-b" })
	local head = kit.el(body, "head", "span", { class = "oc-t" })
	if naming then
		if renaming ~= id then
			draft = chat.title or ""
		end
		local well = kit.el(head, "namer", "span", { class = "oc-namer" })
		local field = kit.field(well, "name", {
			class = "oc-rename",
			spellcheck = "false",
			["aria-label"] = c.t("list.name"),
			value = draft,
			keys = NAME_KEYS,
			on = NAME_ON,
		}, false, node)
		if renaming ~= id then
			renaming = id
			enter(well.key, field.key)
		end
	else
		kit.el(head, "title", "span", { class = "oc-lbl", text = title })
	end
	if says or where then
		local line = kit.el(body, "line", "span", { class = "oc-l2" })
		if where then
			kit.el(line, "where", "span", { class = "oc-where", text = if says then where .. " · " else where })
		end
		if says then
			fx.line(c, line, "says", chat)
		end
	end

	local tail = kit.el(node, "tail", "span", { class = "oc-end" })
	local facts = kit.el(tail, "facts", "span", { class = "oc-mt" })
	if tag then
		kit.el(facts, "tag", "span", { class = "oc-tag", text = tag })
	end
	if chat.hot or (chat.cold and opts.age) then
		fx.chip(c, facts, "chip", chat)
	end
	if when then
		kit.el(facts, "age", "span", { text = when })
	end
	local tools = kit.el(tail, "tools", "span", { class = "oc-hv" })
	c.icon(
		kit.place(node, "menu", tools, "button", {
			type = "button",
			class = "oc-ib",
			tabindex = "-1",
			["aria-label"] = c.t("list.menu"),
		}),
		"icon",
		"ellipsis"
	)
	if chat.tab and not look.asleep then
		c.icon(
			kit.place(node, "close", tools, "button", {
				type = "button",
				class = "oc-ib",
				tabindex = "-1",
				title = c.m.words.labels.close_tab,
				["aria-label"] = c.m.words.labels.close_tab,
			}),
			"icon",
			"x"
		)
	end

	if live then
		fx.glyph(c, kit.el(node, "slot", "span", { class = "oc-slot", title = status }), "mark", chat)
	elseif chat.term and not opts.icons then
		c.icon(kit.el(node, "slot", "span", { class = "oc-slot" }), "mark", "terminal")
	end
end

-- With `list` ({key, ids, pins, accept}) the rows can be sorted and take drops. Returns how many had no room.
local function drawRows(parent, key: string, ids: { string }, look, list)
	local box = kit.el(parent, key, "div", {
		class = "oc-rows",
		keys = if list then ROW_ORDER_KEYS else ROW_KEYS,
		["data-drop-accept"] = list and list.accept,
		on = if list then ROWS_ZONE_ON else ROWS_ON,
	})
	if list then
		zones[box.key] = { list = list, at = "row" }
	end
	local cut, most = 0, look.most or MAX_ROWS
	for _, id in ids do
		if #stops >= most and c.m.chats[id].st == "closed" then
			cut += 1
		else
			drawRow(box, id, look)
		end
	end
	return cut
end

local function drawMore(parent, key: string, more: number, ids: { string }, cut: number)
	local function button(name: string, text: string, click)
		kit.el(parent, name, "button", {
			type = "button",
			class = "oc-more",
			text = text,
			motion = moves,
			on = { click = click },
		})
	end
	local function toggle()
		c.act("more", key)
	end

	if cut > 0 then
		-- Rows without room are reached by searching.
		button("cut", c.t("list.more", { n = c.num(more + cut) }), function()
			c.set({ find = true })
		end)
	elseif more > 0 then
		button("more", c.t("list.more", { n = c.num(more) }), toggle)
	end
	if more > 0 then
		return
	end
	local limit, closed = c.m.opts.limit, 0
	for _, id in ids do
		if c.m.chats[id].st == "closed" then
			closed += 1
		end
	end
	if limit >= 0 and closed > limit then
		button("more", c.t("list.less"), toggle)
	end
end

-- ---------------------------------------------------------------- groups

-- A group's title row. Only a project has `project` and `list`; the others show how many chats they hold.
local function drawHead(group, key: string, name: string, open: boolean, count: number?, project, list)
	local head = kit.el(group, "head", "div", {
		class = "oc-head",
		title = project and project.path,
		motion = moves,
		drag = project and { payload = "g:" .. key, threshold = DRAG_PX },
		keys = project and ORDER_KEYS,
		["data-drop-accept"] = list and list.accept,
		on = if project then PROJECT_ON else HEAD_ON,
	})
	headOf[head.key] = { key = key, open = open }
	if list then
		zones[head.key] = { list = list, at = "top" }
	end

	local blaze = if project then project.blaze or 0 else 0
	local dep = { stamp, name, tostring(open), count or "", c.m.profile, blaze }
	if project then
		table.insert(dep, project.running or 0)
		table.insert(dep, project.share or 0)
		for _, chat in SUMMARY do
			table.insert(dep, project.sum[chat.st])
		end
	end
	if kit.memo(head, table.concat(dep, "\1")) then
		return
	end

	local fold = kit.el(head, "fold", "button", {
		type = "button",
		class = "oc-fold",
		["aria-expanded"] = tostring(open),
	})
	kit.el(fold, "name", "span", { class = "oc-nm", text = name })
	c.icon(fold, "chev", "chevron-right", if open then "oc-chev oc-open" else "oc-chev")
	if blaze > 0 then
		fx.groupChip(c, fold, "chip", project)
	end

	if not open then
		local sum = kit.el(head, "sum", "span", { class = "oc-sum" })
		if project then
			for _, chat in SUMMARY do
				local n = project.sum[chat.st]
				if n > 0 then
					local mark = kit.el(sum, chat.st, "span", { title = c.num(n) .. " · " .. c.t("list." .. chat.st) })
					fx.glyph(c, mark, "mark", chat)
					kit.el(mark, "n", "span", { text = c.num(n) })
				end
			end
		else
			kit.el(sum, "n", "span", { text = count and c.num(count) })
		end
	end
	if project then
		local tools = kit.el(head, "tools", "span", { class = "oc-act" })
		c.icon(
			kit.place(head, "menu", tools, "button", {
				type = "button",
				class = "oc-ib",
				["aria-haspopup"] = "menu",
				["aria-label"] = c.t("list.projectMenu") .. ": " .. name,
			}),
			"icon",
			"ellipsis"
		)
		c.icon(
			kit.place(head, "plus", tools, "button", {
				type = "button",
				class = "oc-ib",
				title = c.t("list.newWith", { profile = c.m.profile }),
				["aria-label"] = c.t("list.newIn", { name = name }),
			}),
			"icon",
			"plus"
		)
	end
end

local PROJECT_ROWS = table.freeze({ drag = true, pill = "proj", most = MAX_PROJECT_ROWS })

local function drawProject(parent, project)
	local id, open = project.id, project.open
	local name = token(id)
	local ids = if open then settle(id, project.ids) else {}
	local list = { key = id, ids = ids, pins = false, accept = "c" .. name .. ":" }
	local group = kit.place(panes, "g:" .. name, parent, "div", {
		class = (if open then "oc-group oc-open " else "oc-group ") .. fx.groupClass(c, project),
		["data-drop-accept"] = list.accept,
		on = ZONE_ON,
	})
	groupOf[group.key] = id
	at[group.key] = #stops
	zones[group.key] = { list = list, at = "end" }
	fx.group(c, group, project)
	drawHead(group, id, project.name, open, nil, project, list)
	if open then
		local cut = 0
		if #ids > 0 then
			cut = drawRows(group, "rows", ids, PROJECT_ROWS, list)
		elseif project.more == 0 then
			local pinned = false
			for _, pin in c.m.pins do
				pinned = pinned or c.m.chats[pin].p == id
			end
			kit.el(group, "empty", "div", { class = "oc-empty", text = c.t(if pinned then "list.allPinned" else "list.empty") })
		end
		drawMore(group, id, project.more, ids, cut)
	end
end

local MISSING_ROWS = table.freeze({ drag = true, pill = "loose" })
local SNOOZED_ROWS = table.freeze({ drag = true, pill = "loose", asleep = true })

local function drawAside(parent, key: string, name: string, from, look)
	if from.total == 0 then
		return
	end
	local group = kit.place(panes, "g:" .. key, parent, "div", {
		class = if from.open then "oc-group oc-open" else "oc-group",
	})
	at[group.key] = #stops
	drawHead(group, key, name, from.open, from.total)
	if from.open then
		local ids = settle(key, from.ids)
		local cut = drawRows(group, "rows", ids, look)
		drawMore(group, key, from.more or 0, if from.more then ids else {}, cut)
	end
end

-- ---------------------------------------------------------------- panes

-- A section with its title. Returns the title row, for its tools, and the scroller, nil while the section is shut.
local function drawPane(id: string, title: string, list)
	local shut = c.m.sections[id].shut
	local node = kit.el(panes, id, "section", { class = "oc-pane", ["aria-label"] = title, on = SIZES[id] })
	at[node.key] = #stops
	local accept, on = list and list.accept, if list then ZONE_ON else nil
	local head = kit.el(node, "sec", "div", {
		class = "oc-sec",
		motion = moves,
		["data-drop-accept"] = accept,
		on = on,
	})
	local fold = kit.el(head, "fold", "button", {
		type = "button",
		class = "oc-fold",
		["aria-expanded"] = tostring(not shut),
		on = {
			click = function()
				c.act("shut", id, if shut then 0 else 1)
			end,
		},
	})
	kit.el(fold, "name", "span", { text = title })
	c.icon(fold, "chev", "chevron-right", if shut then "oc-chev" else "oc-chev oc-open")

	local scroll = nil
	if not shut then
		scroll = kit.el(node, "scroll", "div", { class = "oc-scroll", ["data-drop-accept"] = accept, on = on })
	end
	if list then
		zones[head.key] = { list = list, at = "top" }
		if scroll then
			zones[scroll.key] = { list = list, at = "end" }
		end
	end
	return node, head, scroll
end

local function drawCut(pane, id: string, off: boolean)
	local class = "oc-cut"
	if off then
		class ..= " oc-off"
	elseif sizing and sizing.id == id then
		class ..= " oc-on"
	end
	kit.el(pane, "cut", "div", {
		class = class,
		role = "separator",
		tabindex = if off then "-1" else "0",
		title = c.t("list.sizeHint"),
		["aria-orientation"] = "horizontal",
		["aria-label"] = c.t("list.size"),
		keys = CUT_KEYS,
		on = CUT_ON[id],
	})
end

local function heightOf(id: string): number?
	if sizing and sizing.id == id and sizing.h then
		return sizing.h
	elseif pending.size == id then
		return pending.h
	end
	return c.m.sections[id].h
end

local opensKey: string? = nil

local function showOpen(on: boolean)
	c.set({ opens = on })
	-- The button stands in another place in the other view. This does nothing while a terminal has the focus.
	if opensKey then
		c.ui.focus(opensKey)
	end
end

local TOPICS_KEYS = table.freeze({ down = "rows" })

-- The heading beside Pinned that leaves only what is open in a tab.
local function drawOpens(head)
	local on = view == "open"
	local button = kit.el(head, "opens", "button", {
		type = "button",
		class = if on then "oc-opens oc-on" else "oc-opens",
		["aria-pressed"] = tostring(on),
		on = {
			click = function()
				showOpen(not on)
			end,
		},
	})
	opensKey = button.key
	kit.el(button, "name", "span", { text = c.t("list.open") })
	kit.el(button, "n", "span", { class = "oc-opens-n", text = c.num(#c.m.open) })
end

-- Holds the place of the Pinned heading where that section is not drawn.
local function drawTopics(root)
	local head = kit.el(root, "topics", "div", {
		class = "oc-sec",
		keys = TOPICS_KEYS,
		on = {
			shortcut = function()
				if stops[1] then
					goTo(stops[1])
				end
			end,
		},
	})
	local on = view == "open"
	kit.el(head, "pinned", "button", {
		type = "button",
		class = "oc-fold",
		text = c.t("list.pinned"),
		disabled = not on,
		on = {
			click = function()
				showOpen(false)
			end,
		},
	})
	drawOpens(head)
end

local PINNED_ROWS = table.freeze({ drag = true, where = true, pill = "pin" })
local LOOSE_ROWS = table.freeze({ drag = true, pill = "loose" })

local function drawPinned(list)
	local sections = c.m.sections
	local pane, head, scroll = drawPane("pin", c.t("list.pinned"), list)
	drawOpens(head)
	if scroll then
		drawRows(scroll, "rows", list.ids, PINNED_ROWS, list)
	end
	drawCut(pane, "pin", sections.pin.shut or sections.proj.shut)
end

local function drawProjects(byId)
	local m = c.m
	local before = #stops
	local pane, head, scroll = drawPane("proj", c.t("list.projects"))
	if m.frozen > 0 then
		kit.el(head, "frozen", "button", {
			type = "button",
			class = "oc-frozen",
			text = c.t("list.closeFrozen", { n = c.num(m.frozen) }),
			on = {
				click = function()
					c.set({ dialog = { kind = "closeFrozen" } })
				end,
			},
		})
	end
	c.icon(
		kit.el(head, "settings", "button", {
			type = "button",
			class = "oc-ib",
			title = c.t("list.settings"),
			["aria-label"] = c.t("list.settings"),
			on = {
				click = function()
					c.set({ page = "look" })
				end,
			},
		}),
		"icon",
		"sliders-horizontal"
	)
	if scroll then
		if #projectIds > 0 then
			local groups = kit.el(scroll, "groups", "div", {
				class = "oc-groups",
				["data-drop-accept"] = "g:",
				on = GROUPS_ON,
			})
			for _, id in projectIds do
				drawProject(groups, byId[id])
			end
		else
			local text = c.t(if m.status == "loading" then "list.loading" else "list.empty")
			kit.el(scroll, "empty", "div", { class = "oc-empty", role = "status", text = text })
		end
	end
	guess.proj = math.min(400, FRAME + CUT + HEAD * #projectIds + ROW * (#stops - before))
	drawCut(pane, "proj", m.sections.proj.shut or m.sections.loose.shut)
end

local function drawLoose(ids: { string })
	local m = c.m
	local list = { key = "#loose", ids = ids, pins = false, accept = "cl:" }
	local _, head, scroll = drawPane("loose", c.t("list.noProject"), list)
	c.icon(
		kit.el(head, "plus", "button", {
			type = "button",
			class = "oc-ib",
			title = c.t("list.newWith", { profile = m.profile }),
			["aria-label"] = c.t("list.newLoose"),
			on = {
				click = function()
					c.act("new", "", "")
				end,
				contextmenu = function(_, ev, node)
					c.set({ menu = { kind = "plus", id = "", at = node.key, x = ev.x, y = ev.y } })
				end,
			},
		}),
		"icon",
		"plus"
	)
	if scroll then
		local cut = drawRows(scroll, "rows", ids, LOOSE_ROWS, list)
		drawMore(scroll, "#loose", m.loose.more, ids, cut)
		drawAside(scroll, "#missing", c.t("list.missing"), m.missing, MISSING_ROWS)
		drawAside(scroll, "#snoozed", c.t("list.snoozed"), m.snoozed, SNOOZED_ROWS)
	end
end

local function drawAll(root)
	local m = c.m
	local sections = m.sections
	local byId, order = {}, {}
	for i, project in m.projects do
		byId[project.id] = project
		order[i] = project.id
	end
	projectIds = settle("#projects", order)
	local loose = settle("#loose", m.loose.ids)
	local pins = { key = "#pins", ids = settle("#pins", m.pins), pins = true, accept = "c" }
	guess.pin = math.min(240, FRAME + CUT + TALL * #pins.ids)

	-- What No project keeps for itself while Projects wants the room: about its natural height.
	local rest = FRAME
	if not sections.loose.shut then
		local lines = math.min(#loose, 5)
		if m.missing.total > 0 then
			lines += 1
		end
		if m.snoozed.total > 0 then
			lines += 1
		end
		rest = math.round((44 + 33 * lines) * 14 / 13)
	end

	local class = "oc-panes"
	if #pins.ids > 0 then
		class ..= " oc-pins"
	else
		drawTopics(root)
	end
	local pinned = if sections.pin.shut then nil else heightOf("pin")
	local fixed = if sections.proj.shut then nil else heightOf("proj")
	if fixed then
		class ..= " oc-fixed"
	end
	if sizing then
		class ..= " oc-sizing"
	end
	if swapped then
		class ..= " oc-swap"
	end
	panes = kit.el(root, "all", "div", {
		class = class,
		["--oc-pin-h"] = pinned and pinned .. "px",
		["--oc-proj-h"] = fixed and fixed .. "px",
		["--oc-rest"] = rest .. "px",
		["data-drop-accept"] = "c",
		keys = PANES_KEYS,
		on = if sizing then SIZING_ON else ALL_ON,
	})
	zones[panes.key] = { at = "none" }

	if #pins.ids > 0 then
		drawPinned(pins)
	end
	drawProjects(byId)
	drawLoose(loose)
	if #pins.ids == 0 then
		local zone = kit.el(panes, "drop", "div", {
			class = "oc-dropz",
			text = c.t("list.dropPin"),
			["aria-hidden"] = "true",
			["data-drop-accept"] = "c",
			on = ZONE_ON,
		})
		zones[zone.key] = { list = pins, at = "top" }
	end
end

local FOUND_ROWS = table.freeze({ where = true, pill = "one" })

-- The one scroller of the search and attention views.
local function drawOne(root, key: string)
	local class = "oc-panes oc-one oc-view-" .. key
	panes = kit.el(root, key, "div", {
		class = if swapped then class .. " oc-swap" else class,
		keys = PANES_KEYS,
		on = PANES_ON,
	})
	return kit.el(kit.el(panes, "one", "section", { class = "oc-pane" }), "scroll", "div", { class = "oc-scroll" })
end

local function drawSearch(root, search)
	local scroll = drawOne(root, "search")
	local n = search.total
	local head = kit.el(scroll, "sec", "div", { class = "oc-sec oc-found", role = "status" })
	kit.el(head, "name", "span", {
		class = "oc-sec-nm",
		text = c.t("list.results", { n = n }),
	})
	if #search.ids == 0 then
		kit.el(scroll, "empty", "div", { class = "oc-empty", text = c.t("list.noResults") })
	else
		drawRows(scroll, "rows", settle("?" .. search.q, search.ids), FOUND_ROWS)
	end
end

local OPEN_ROWS = table.freeze({ beside = true, pill = "one" })

local function drawOpen(root)
	drawTopics(root)
	local scroll = drawOne(root, "open")
	if #c.m.open == 0 then
		kit.el(scroll, "empty", "div", { class = "oc-empty", text = c.t("list.noOpen") })
	else
		drawRows(scroll, "rows", settle("#open", c.m.open), OPEN_ROWS)
	end
end

local function drawAttention(root)
	local scroll = drawOne(root, "bell")
	local any = false
	for _, group in c.m.attention.groups do
		if #group.ids > 0 then
			any = true
			local head = kit.el(scroll, "sec:" .. group.st, "div", { class = "oc-sec oc-sub", motion = moves })
			kit.el(head, "name", "span", { class = "oc-sec-nm", text = c.t("list." .. group.st) })
			kit.el(head, "n", "span", { class = "oc-sec-n", text = c.num(#group.ids) })
			drawRows(scroll, "rows:" .. group.st, settle("!" .. group.st, group.ids), FOUND_ROWS)
		end
	end
	if not any then
		kit.el(scroll, "empty", "div", { class = "oc-empty", text = c.t("list.noNeeds") })
	end
end

-- ---------------------------------------------------------------- top row

local FIND_KEYS = table.freeze({ down = "results" })
local FIND_ON = table.freeze({
	input = function(_, ev)
		c.set({ q = ev.value })
		c.act("search", ev.value)
	end,
	shortcut = function()
		if stops[1] then
			goTo(stops[1])
		end
	end,
})

local function newChat()
	local m = c.m
	local chat = m.sel and m.chats[m.sel]
	c.act("new", if chat then chat.p else "", "")
end

local function drawNav(root)
	local bar = kit.el(root, "nav", "div", { class = "oc-nav" })
	if c.s.find then
		local well = kit.el(bar, "find", "div", { class = "oc-find" })
		c.icon(well, "icon", "search")
		local field = kit.field(well, "field", {
			placeholder = c.t("list.searchHint"),
			spellcheck = "false",
			["aria-label"] = c.t("list.search"),
			value = c.s.q,
			debounce = 120,
			keys = FIND_KEYS,
			on = FIND_ON,
		})
		c.icon(
			kit.el(well, "close", "button", {
				type = "button",
				class = "oc-ib",
				title = c.t("list.closeSearch"),
				["aria-label"] = c.t("list.closeSearch"),
				on = {
					click = function()
						c.set({ find = false, q = "" })
						c.act("search", "")
						c.ui.focus(kit.key(bar, "search"))
					end,
				},
			}),
			"icon",
			"x"
		)
		if not finding then
			finding = field.key
			enter(well.key, field.key)
		end
		return
	end
	finding = nil

	local open = c.s.menu ~= nil and c.s.menu.kind == "profiles"
	local box = kit.el(bar, "new", "div", { class = if open then "oc-newc oc-open" else "oc-newc" })
	local make = kit.el(box, "make", "button", { type = "button", class = "oc-mk", on = { click = newChat } })
	c.icon(make, "icon", "square-pen")
	kit.el(make, "name", "span", { text = c.t("list.newChat") })
	local as = kit.el(box, "as", "button", {
		type = "button",
		class = "oc-as",
		title = c.t("list.pick"),
		["aria-haspopup"] = "menu",
		["aria-expanded"] = tostring(open),
		["aria-label"] = c.t("list.pick") .. ": " .. c.m.profile,
		on = {
			click = function(_, _, node)
				local menu = c.s.menu
				local shut = menu and menu.kind == "profiles"
				c.set({ menu = if shut then c.NIL else { kind = "profiles", at = node.key } })
			end,
		},
	})
	kit.el(as, "name", "span", { class = "oc-as-nm", text = c.m.profile })
	c.icon(as, "icon", "chevrons-up-down")

	c.icon(
		kit.el(bar, "search", "button", {
			type = "button",
			class = "oc-ib oc-sq",
			title = c.t("list.search"),
			["aria-label"] = c.t("list.search"),
			on = {
				click = function()
					c.set({ find = true })
				end,
			},
		}),
		"icon",
		"search"
	)

	-- Unset where Tern has no such setting.
	local hides = c.m.tern.hides
	if hides ~= nil then
		local label = c.t(if hides then "list.stay" else "list.hides")
		c.icon(
			kit.el(bar, "stay", "button", {
				type = "button",
				class = "oc-ib oc-sq",
				title = label,
				["aria-label"] = label,
				on = {
					click = function()
						c.act("autohide", if c.m.tern.hides then "0" else "1")
					end,
				},
			}),
			"icon",
			if hides then "panel-left-dashed" else "panel-left"
		)
	end
end

-- ---------------------------------------------------------------- the pass

local list = {}

function list.render(context, parent)
	c = context
	local m, s = c.m, c.s
	local opts = m.opts
	if m ~= seen then
		seen = m
		pending = { orders = {} }
	end

	local search = if s.find and s.q ~= "" then m.search else nil
	local kind = if search then "search" elseif s.bell then "bell" elseif s.opens then "open" else "all"
	if kind ~= view then
		swapped = view ~= nil
		view, shown, held, sizing = kind, nil, {}, nil
	end

	local animated = m.motion and opts.fxAll
	-- While a divider moves, everything under it follows at once.
	moves = if animated and not sizing then FLIP else nil
	stamp = table.concat({
		m.words.tag,
		tostring(m.motion),
		tostring(opts.fxAll),
		tostring(opts.fxState),
		tostring(opts.fxColor),
		tostring(opts.colors),
		tostring(opts.age),
		tostring(opts.fire),
		tostring(opts.ice),
		tostring(opts.dense),
	}, " ")

	local selected = m.sel ~= shownSel
	if selected and animated and shownSel then
		glide()
	end
	frozen = over and not (selected and pick)
	if selected then
		pick = false
	end
	waiting = false
	if not s.rename then
		renaming = nil
	end

	holding, drawing, filling = {}, {}, {}
	room, behind = BATCH, false
	chatOf, headOf, groupOf, zones = {}, {}, {}, {}
	stops, at, tall = {}, {}, {}

	local root = kit.el(parent, "list", "div", { class = "oc-list" })
	drawNav(root)
	if search then
		drawSearch(root, search)
	elseif kind == "bell" then
		drawAttention(root)
	elseif kind == "open" then
		drawOpen(root)
	else
		drawAll(root)
	end
	if note then
		kit.el(root, "note", "div", { class = "oc-list-note", role = "status", text = note, motion = moves })
	end

	peek.render(c, parent, function(id)
		local key = rowKey(id)
		if not at[key] then
			return nil
		elseif opts.dense then
			return key, if tall[key] then DENSE_TALL else DENSE_ROW
		end
		return key, if tall[key] then TALL else ROW
	end)

	held, filled = holding, filling
	if behind and not catching then
		catching = true
		c.ui.after(1, function()
			catching = false
			c.set({})
		end)
	end
	-- Search results come and go with every letter, so they appear without an entrance.
	shown = if kind == "search" then nil else drawing
	if selected then
		shownSel = m.sel
		local key = m.sel and rowKey(m.sel)
		if key and at[key] then
			c.ui.scroll_into_view(key, "nearest")
		end
	end
end

-- Tern's own list took over, so no row is on screen any more.
function list.clear()
	filled = {}
end

return list
