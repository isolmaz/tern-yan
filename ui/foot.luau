local fx = require("fx")

local RING_MS = 1000

local foot = {}

-- Also runs for the window's command, where a bundle may not send, so the caller ends the core's search.
function foot.toggleBell(c)
	c.set({ bell = not c.s.bell, find = false, q = "" })
end

local function percent(c, n: number): string
	return c.t("shell.percent", { n = n })
end

-- Two units at most: "2h 10m".
local function span(c, minutes: number): string
	minutes = math.max(minutes, 1)
	if minutes < 60 then
		return c.time(minutes)
	end
	local rest = minutes % (if minutes >= 10080 then 10080 elseif minutes >= 1440 then 1440 else 60)
	return if rest >= 1 then c.time(minutes) .. " " .. c.time(rest) else c.time(minutes)
end

local function current(m)
	for _, acct in m.accounts do
		if acct.id == m.acct then
			return acct
		end
	end
	return nil
end

local function facts(c, acct): { string }
	if not acct then
		return { c.t("shell.noLimit") }
	elseif not acct.pct then
		return { c.t("shell.seen", { time = c.time(math.max(acct.seen, 1)) }) }
	end
	local use = c.t("shell." .. acct.kind) .. " " .. percent(c, acct.pct)
	if acct.week and acct.kind ~= "week" then
		use ..= " · " .. c.t("shell.week") .. " " .. percent(c, acct.week)
	end
	local lines = { use }
	if acct.reset then
		table.insert(lines, c.t("shell.resets", { time = span(c, acct.reset) }))
	end
	if acct.eta then
		table.insert(lines, c.t("shell.full", { time = span(c, acct.eta) }))
	end
	return lines
end

-- True for a moment after a chat starts waiting. The first ready model only sets what is already known.
local function rings(c, node): boolean
	local m, slot = c.m, c.k.slot(node)
	if m.status == "ready" and slot.model ~= m then
		local waiting, new = {}, false
		for _, group in m.attention.groups do
			if group.st == "wait" then
				for _, id in group.ids do
					waiting[id] = true
					new = new or (slot.waiting ~= nil and not slot.waiting[id])
				end
			end
		end
		slot.model, slot.waiting = m, waiting
		if new and not slot.rung and m.motion and m.opts.fxAll and m.opts.fxState then
			slot.rung = true
			c.ui.after(RING_MS, function()
				slot.rung = false
				c.set({})
			end, node.key)
		end
	end
	return slot.rung == true
end

function foot.render(c, parent)
	local k, m, s = c.k, c.m, c.s
	local node = k.el(parent, "foot", "div", { class = "oc-foot" })
	local acct = current(m)
	local pct = acct and acct.pct
	local level = if acct then acct.level else 0

	local me = k.el(node, "me", "span", { class = "oc-me", ["aria-hidden"] = "true" })
	fx.ring(c, me, "ring", pct, level, 34)

	local open = s.menu ~= nil and s.menu.kind == "account"
	local who = k.el(node, "who", "button", {
		type = "button",
		class = if open then "oc-who oc-open" else "oc-who",
		["aria-haspopup"] = "menu",
		["aria-expanded"] = tostring(open),
		["aria-label"] = c.t("shell.account")
			.. ": "
			.. m.profile
			.. (if pct then " " .. percent(c, pct) else ""),
		on = {
			click = function()
				local menu = c.s.menu
				c.set({ menu = if menu and menu.kind == "account" then c.NIL else { kind = "account" } })
			end,
		},
	})
	k.el(who, "name", "span", { class = "oc-who-nm", text = m.profile })
	if pct then
		k.el(who, "pct", "span", { class = if level == 2 then "oc-who-pc oc-hi" else "oc-who-pc", text = percent(c, pct) })
	end
	c.icon(who, "more", "chevrons-up-down")

	-- The menu tells the same, and an open tip would take its Escape.
	if not open then
		local lines = facts(c, acct)
		local tip = k.tooltip(node, "tip", who, lines[1], { side = "above", hover = true, class = "oc-tip" })
		for i = 2, #lines do
			k.el(tip, i, "span", { text = lines[i] })
		end
	end

	local count = m.attention.count
	local class = "oc-ib oc-bell"
	if s.bell then
		class ..= " oc-on"
	end
	if rings(c, node) then
		class ..= " oc-rung"
	end
	local label = c.t(if s.bell then "shell.back" else "shell.needs")
	local bell = k.el(node, "bell", "button", {
		type = "button",
		class = class,
		title = label,
		["aria-label"] = if count > 0 then label .. ", " .. count else label,
		["aria-pressed"] = tostring(s.bell),
		on = {
			click = function()
				if c.s.q ~= "" then
					c.act("search", "")
				end
				foot.toggleBell(c)
			end,
		},
	})
	c.icon(bell, "icon", "bell")
	if count > 0 then
		k.el(bell, "count", "span", { class = "oc-badge", text = count })
	end
end

return foot
