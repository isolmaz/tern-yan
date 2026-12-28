local fx = require("fx")

local ARRIVE_MS = 1500
-- The highest `--i` whose word is in before ARRIVE_MS: `.oc-arrive .oc-w` in fx.css takes 240 + 45 * i + 420 ms.
local LAST_STEP = 17
-- Length of `oc-need-out` in foot.css.
local LEAVE_MS = 260

local card = {}

-- Keeps `value` in state[name] for `ms`, then drops it and draws again.
local function hold(c, owner: string, state, name: string, value, ms: number)
	local held = { value = value }
	state[name] = held
	c.ui.after(ms, function()
		if state[name] == held then
			state[name] = nil
			c.set({})
		end
	end, owner)
end

local function draw(c, parent, chat, class: string?)
	local k = c.k
	local leaving = class == "oc-leaving"
	local line = chat.line
	local question = if line and (line.k == "ask" or line.k == "plan") then fx.said(c, line) else nil
	local title = chat.title or c.t("list.newChat")
	local answer = c.t("shell.answer")
	local node = k.el(parent, "need:" .. chat.id, "button", {
		type = "button",
		class = if class then "oc-need " .. class else "oc-need",
		["aria-label"] = answer .. ": " .. title .. (if question then ". " .. question else ""),
		["aria-hidden"] = leaving,
		tabindex = if leaving then "-1" else nil,
		on = {
			click = function()
				c.act("open", chat.id)
			end,
		},
	})
	fx.card(c, node)

	local head = k.el(node, "head", "span", { class = "oc-need-a" })
	fx.glyph(c, head, "mark", chat)
	k.el(head, "title", "span", { class = "oc-need-t", text = title })

	if question then
		if class == "oc-arrive" then
			local box, words = k.el(node, "question", "span", { class = "oc-need-q" }), {}
			for word in string.gmatch(question, "%S+") do
				table.insert(words, word)
			end
			local step = math.min(1, LAST_STEP / (#words - 1))
			for i, word in words do
				k.el(box, i, "span", { class = "oc-w", ["--i"] = (i - 1) * step, text = word .. " " })
			end
		else
			k.el(node, "question", "span", { class = "oc-need-q", text = question })
		end
	end

	local meta = k.el(node, "meta", "span", { class = "oc-need-m" })
	local where = chat.pname or c.t(if chat.missing then "list.missing" else "list.noProject")
	k.el(meta, "where", "span", { class = "oc-need-p", text = where .. " · " .. chat.prof })
	k.el(meta, "answer", "span", { class = "oc-need-go", text = answer })
end

function card.render(c, parent)
	local m, s = c.m, c.s
	local slot = c.k.slot(parent)
	local state = slot.card
	if state == nil then
		state = {}
		slot.card = state
	end

	local chat = if m.need and m.opts.ask and not s.bell and s.q == "" then m.chats[m.need] else nil
	local was = state.shown
	if
		(chat and chat.id) ~= (was and was.id)
		and state.ready
		and m.motion
		and m.opts.fxAll
		and m.opts.fxState
	then
		if was then
			hold(c, parent.key, state, "leaving", was, LEAVE_MS)
		end
		if chat then
			hold(c, parent.key, state, "arriving", chat.id, ARRIVE_MS)
		end
	end
	state.shown, state.ready = chat, m.status == "ready"

	local leaving, arriving = state.leaving, state.arriving
	if leaving and not (chat and chat.id == leaving.value.id) then
		draw(c, parent, leaving.value, "oc-leaving")
	end
	if chat then
		draw(c, parent, chat, if arriving and arriving.value == chat.id then "oc-arrive" else nil)
	end
end

return card
