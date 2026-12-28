-- The card beside the chat under the pointer. Its facts are read only for that chat, so it opens with their arrival.
local art = require("art")
local fx = require("fx")

local kit = tern.kit

local peek = {}

local WAIT_MS = table.freeze({ fast = 200, normal = 450, slow = 900 })
-- Long enough to cross from one row to the next with the card open.
local LEAVE_MS = 140
local FILLING, FULL = 70, 85
-- Between the row and the card: the arrow and the space in front of it.
local GAP_PX = 17
-- Tern scales every length by the size of its interface text; at this size a length is as long as in the viewport.
local BASE_SIZE = 13

local STATUS = table.freeze({ work = true, wait = true, err = true, done = true })

local c: any
-- The chat under the pointer, whether it has been there long enough, and the chat whose card is drawn.
local aim: string? = nil
local due = false
local drawn: string? = nil
local timer: number? = nil
-- Whether the core follows a chat for the card.
local asked = false
-- Where the rows under the pointer start, in viewport pixels.
local tops: { [string]: number } = {}

local function stop()
	if timer then
		c.ui.cancel(timer)
		timer = nil
	end
end

function peek.hide()
	if not aim and not due then
		return
	end
	stop()
	aim, due = nil, false
	table.clear(tops)
	if drawn then
		drawn = nil
		c.set({})
	end
end

-- Tern sends to the core only from an event, so the question goes out at once and the core waits for the pointer to rest.
function peek.enter(context, id: string, ev)
	c = context
	local opts = c.m.opts
	if not opts.peek or c.m.chats[id].term then
		peek.hide()
		return
	end
	stop()
	aim, tops[id] = id, ev.clientY - ev.y
	c.act("peek", id)
	asked = true
	if not due then
		timer = c.ui.after(WAIT_MS[opts.peekAt], function()
			timer, due = nil, true
			c.set({})
		end)
	end
end

function peek.leave(id: string)
	if aim ~= id then
		return
	end
	stop()
	if due then
		timer = c.ui.after(LEAVE_MS, function()
			timer = nil
			peek.hide()
		end)
	else
		aim = nil
	end
end

-- The pointer left the list, so the core need not follow a chat any more.
function peek.done()
	if asked then
		c.act("peek", "")
		asked = false
	end
end

-- One effect at a time, and what needs the user comes first.
local function effect(m, chat): (string, number)
	local opts, st = m.opts, chat.st
	if not opts.fxAll or opts.peekFx == "off" then
		return "none", 0
	elseif st == "wait" or st == "err" then
		return if opts.fxState then st else "none", 0
	elseif chat.hot then
		return "fire", chat.hot
	elseif chat.cold then
		return "ice", chat.cold
	end
	return if opts.fxState and STATUS[st] then st else "none", 0
end

local function tokens(n: number): string
	if n < 1000 then
		return c.num(n // 1)
	elseif n < 1e6 then
		return c.t("peek.thousand", { n = c.num(math.round(n / 1000)) })
	end
	return c.t("peek.million", { n = c.decimal(n / 1e6, 1) })
end

local function drawSkin(box, kind: string, level: number, lights: number, moving: boolean)
	local skin = kit.el(box, "skin", "span", { class = "oc-pk-skin" })
	if moving and (kind == "work" or kind == "wait") then
		kit.el(skin, "beam", "i", { class = "oc-pk-beam", ["--oc-step"] = string.format("%.3f%%", 100 / lights) })
	end
	kit.el(skin, "in", "i", { class = "oc-pk-in" })
	if not moving then
		return
	end
	if kind == "fire" then
		fx.parts(c, skin, "foot", "oc-pk-foot", level, art.fire(level))
		fx.parts(c, skin, "side", "oc-pk-side", level, art.rising(level))
	elseif kind == "ice" then
		fx.parts(c, skin, "foot", "oc-pk-foot", level, art.ice(level))
		if level == 3 then
			fx.parts(c, skin, "side", "oc-pk-side", level, art.falling)
		end
	elseif kind == "err" then
		kit.el(skin, "wire", "span", { class = "oc-pk-foot oc-pk-wire", svg = art.wire })
	elseif kind == "done" then
		kit.el(skin, "sweep", "i", { class = "oc-pk-sweep" })
	end
end

local function drawText(box, p, chat, kind: string, moving: boolean)
	local m = c.m
	local st, more = chat.st, m.opts.peekMore
	local text = kit.el(box, "text", "div", { class = "oc-pk-text" })
	kit.el(text, "title", "div", { class = "oc-pk-t", text = chat.title or c.t("list.newChat") })

	local head = kit.el(text, "head", "div", { class = "oc-pk-st" })
	kit.el(head, "dot", "i", { class = "oc-pk-dot" })
	kit.el(head, "state", "span", {
		class = "oc-pk-now",
		text = c.t(if st == "idle" or st == "closed" then "peek." .. st else "list." .. st),
	})
	kit.el(head, "age", "span", { text = c.time(p.min) })
	local where = chat.pname or c.t(if chat.missing then "list.missing" else "list.noProject")
	kit.el(head, "where", "span", { class = "oc-pk-where", text = where .. " · " .. chat.prof })

	if p.says then
		local quote = kit.el(text, "says", "div", { class = "oc-pk-q" })
		kit.el(quote, "kind", "span", { class = "oc-pk-k", text = c.t(if p.says.k == "plan" then "peek.ask" else "peek." .. p.says.k) })
		kit.el(quote, "text", "span", { class = "oc-pk-s", text = fx.said(c, p.says) or c.t("list.err") })
	end

	local facts = kit.el(text, "facts", "div", { class = "oc-pk-f" })
	local function fact(key: string, name: string, value: string)
		local line = kit.el(facts, key, "div", { class = "oc-pk-l" })
		kit.el(line, "k", "span", { class = "oc-pk-k", text = name })
		kit.el(line, "v", "span", { class = "oc-pk-v", text = value })
	end

	if p.used and p.max then
		local pct = math.clamp(math.round(100 * p.used / p.max), 0, 100)
		local share = c.pct(pct)
		fact("memory", c.t("peek.memory"), if more then tokens(p.used) .. " / " .. tokens(p.max) .. " · " .. share else share)
		local level = if pct >= FULL then " oc-pk-full" elseif pct >= FILLING then " oc-pk-high" else ""
		local bar = kit.el(facts, "bar", "div", { class = "oc-pk-bar" .. level, ["--oc-pct"] = pct .. "%" })
		kit.el(bar, "fill", "i", { class = "oc-pk-fill" })
		if kind == "fire" and moving then
			kit.el(bar, "tip", "span", { class = "oc-pk-fuse", svg = art.flame })
		end
		if level ~= "" then
			local old = pct >= FULL and (st == "idle" or st == "closed")
			kit.el(facts, "hint", "div", {
				class = "oc-pk-hint" .. level,
				text = c.t(if old then "peek.full" else "peek.filling"),
			})
		end
	elseif p.used then
		fact("memory", c.t("peek.memory"), c.t("peek.tokens", { n = tokens(p.used) }))
	end

	if more then
		if p.tasks then
			local now = p.tasks.now
			fact("tasks", c.t("peek.tasks"), c.num(p.tasks.done) .. "/" .. c.num(p.tasks.total) .. (if now then " · " .. now else ""))
		end
		if p.who then
			fact("who", c.t("peek.who"), table.concat(p.who, ", "))
		end
		if chat.use then
			for _, acct in m.accounts do
				if acct.id == chat.acct then
					local by = if m.opts.fireBy == "pace" then "peek.pace" else "peek.since"
					fact("limit", c.t("peek." .. acct.kind), c.t(by, { p = c.pct(chat.use) }))
					if acct.reset then
						fact("reset", c.t("peek.reset"), c.t("list.in", { time = c.span(acct.reset) }))
					end
				end
			end
		end
	end

	if p.cost then
		fact("cost", c.t("peek.cost"), "$" .. c.decimal(p.cost, 2))
	end
	if p.model then
		local effort = p.effort and c.t("peek.effort." .. p.effort, { default = p.effort })
		fact("model", c.t("peek.model"), p.model .. (if effort then " · " .. effort else ""))
	end
end

-- `rowOf` gives the key and the height of a chat's row, nil when it is not on screen. Until the facts of the next chat
-- arrive the card stays at the last one.
function peek.render(context, parent, rowOf: (id: string) -> (string?, number?))
	c = context
	local m, s = c.m, c.s
	local p = m.peek
	if not (due and p and m.opts.peek) or s.menu or s.page or s.dialog or s.rename then
		return
	end
	local chat = m.chats[p.id]
	local target, height = rowOf(p.id)
	if not (chat and target and height) or (p.id ~= aim and p.id ~= drawn) then
		return
	end
	drawn = p.id

	local kind, level = effect(m, chat)
	local moving = m.motion and m.opts.peekFx == "full"
	local class = "oc-pk oc-pk-" .. kind
	if level > 0 then
		class ..= " oc-pk" .. level
	end
	if not moving then
		class ..= " oc-pk-calm"
	end

	-- The layer is a line at the top of the row. Around the middle of that row stand the arrow and, as far as the window
	-- has room, the card.
	local layer = kit.el(parent, "peek", "div", { class = "oc-pk-at", ["aria-hidden"] = "true" })
	local slot = kit.slot(layer)
	if slot.target ~= target then
		slot.target = target
		c.ui.layer(layer.key, "tooltip", { trap = "none" })
		c.ui.anchor(layer.key, target, { side = "right", gap = GAP_PX, margin = 0, dismiss = false })
	end

	local line = kit.el(layer, "line", "div", { class = "oc-pk-line" })
	-- Another chat is another card, so its effect spreads anew.
	local name = p.id .. " " .. kind .. level
	local half = height / 2 .. "px"
	local box = kit.el(line, "card " .. name, "div", {
		class = class,
		["--oc-half"] = half,
		["--oc-mid"] = string.format("%.1fpx", tops[p.id] * BASE_SIZE / (m.tern.size or BASE_SIZE) + height / 2),
	})
	if kind == "ice" and level == 3 and moving then
		fx.parts(c, box, "icl", "oc-icl", 1, art.icicles)
	end
	local card = kit.el(box, "card", "div", { class = "oc-pk-card" })
	if kind ~= "none" then
		drawSkin(card, kind, level, math.clamp(chat.subs or 1, 1, 6), moving)
	end
	drawText(card, p, chat, kind, moving)
	if kind == "ice" and level == 3 and moving then
		kit.el(box, "snow", "span", { class = "oc-snow", svg = art.snow })
	end

	local arrow = kit.el(line, "arrow " .. name, "div", { class = class .. " oc-pk-points", ["--oc-half"] = half })
	if kind == "wait" and moving then
		kit.el(arrow, "ping", "i", { class = "oc-pk-ping" })
		kit.el(arrow, "ping2", "i", { class = "oc-pk-ping oc-pk-ping2" })
	end
	kit.el(arrow, "arrow", "span", {
		class = "oc-pk-arrow",
		svg = if kind == "ice" and level == 3 then art.shard else art.arrow,
	})
end

return peek
