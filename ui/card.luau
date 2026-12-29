local fx = require("fx")

local ARRIVE_MS = 1500
-- The highest `--i` whose word is in before ARRIVE_MS: `.oc-arrive .oc-w` in fx.css takes 240 + 45 * i + 420 ms.
local LAST_STEP = 17
-- Length of `oc-need-out` in foot.css.
local LEAVE_MS = 260
-- A request stands this long before it takes an answer: the click may have been meant for the one before it.
local SETTLE_MS = 700
-- An answer that changed nothing can be given again after this time.
local SENT_MS = 5000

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

-- With `reply`, omp's request can be answered on the card; `busy` holds its buttons back.
local function draw(c, parent, chat, class: string?, busy: boolean?, reply: ((string) -> ())?)
	local k = c.k
	local leaving = class == "oc-leaving"
	local gate = chat.gate
	local line = chat.line
	local question = if gate and gate.s then gate.s elseif line and (line.k == "ask" or line.k == "plan") then fx.said(c, line) else nil
	local title = chat.title or c.t("list.newChat")
	local answer = c.t("shell.answer")
	local look = if class then "oc-need " .. class else "oc-need"
	-- Tern's card asks the same and also takes the answer; chrome.css then hides this one.
	if c.m.lone and not gate and not leaving then
		look ..= " oc-lone"
	end
	local label = title .. (if question then ". " .. question else "")
	local node
	if gate then
		node = k.el(parent, "gate:" .. chat.id, "div", {
			class = look,
			role = "group",
			["aria-label"] = label,
			["aria-hidden"] = leaving,
			on = {
				click = function(_, ev, at)
					local what = string.match(ev.target, "^[^/]+", #at.key + 2)
					if what == "yes" or what == "no" then
						if reply and not busy then
							reply(if what == "yes" then "1" else "0")
						end
					elseif what ~= "acts" then -- A button that is held back lets the click through to its row.
						c.act("open", chat.id)
					end
				end,
			},
		})
	else
		node = k.el(parent, "need:" .. chat.id, "button", {
			type = "button",
			class = look,
			["aria-label"] = answer .. ": " .. label,
			["aria-hidden"] = leaving,
			tabindex = if leaving then "-1" else nil,
			on = {
				click = function()
					c.act("open", chat.id)
				end,
			},
		})
	end
	fx.card(c, node)

	local head = k.el(node, "head", "span", { class = "oc-need-a" })
	fx.glyph(c, head, "mark", chat)
	k.el(head, "title", "span", { class = "oc-need-t", text = title })

	if gate and gate.s then
		k.el(node, "question", "span", { class = "oc-need-q oc-need-all", text = question })
	elseif question then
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

	if gate then
		local acts = k.el(node, "acts", "span", { class = "oc-need-acts" })
		local function button(name: string, text: string, extra: string)
			k.place(node, name, acts, "button", {
				type = "button",
				class = "oc-btn" .. extra,
				disabled = busy or leaving,
				["aria-label"] = c.t(text) .. ": " .. label,
				text = c.t(text),
			})
		end
		button("yes", if gate.s then "shell.allow" else "shell.approve", " oc-need-yes")
		if gate.s then
			button("no", "shell.deny", "")
		end
	end

	local meta = k.el(node, "meta", "span", { class = "oc-need-m" })
	local where = chat.pname or c.t(if chat.missing then "list.missing" else "list.noProject")
	k.el(meta, "where", "span", { class = "oc-need-p", text = where .. " · " .. chat.prof })
	if gate then
		k.place(node, "open", meta, "button", {
			type = "button",
			class = "oc-need-go",
			tabindex = if leaving then "-1" else nil,
			text = answer,
		})
	else
		k.el(meta, "answer", "span", { class = "oc-need-go", text = answer })
	end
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

	local gate = if chat and chat.gate then chat.gate.id else nil
	if gate ~= state.gate then
		state.gate = gate
		if gate then
			hold(c, parent.key, state, "settling", gate, SETTLE_MS)
		end
	end

	local leaving, arriving = state.leaving, state.arriving
	if leaving and not (chat and chat.id == leaving.value.id) then
		draw(c, parent, leaving.value, "oc-leaving")
	end
	if chat then
		local sent = state.sent
		local busy = state.settling ~= nil or (sent ~= nil and sent.value == gate)
		draw(c, parent, chat, if arriving and arriving.value == chat.id then "oc-arrive" else nil, busy, function(yes)
			hold(c, parent.key, state, "sent", gate, SENT_MS)
			c.act("answer", chat.id, gate, yes)
			c.set({})
		end)
	end
end

return card
