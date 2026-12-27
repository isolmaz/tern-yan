<p align="center"><img src="assets/logo.svg" width="128" alt="Yan logo: a flame burning in from the side"></p>

# Yan

*Turkish for side, and for burn.*

A [Tern](https://stencil.so/tern) plugin that replaces the vertical tab list with your [omp](https://omp.sh) chats, grouped by project.
It reads chats, limits and spending from every omp profile and never changes a chat file.

| Busy chats burn | Idle ones freeze, and thaw when you write | A question comes to you |
| --- | --- | --- |
| <img src="assets/fire.gif" width="280" alt="Three chats in a project catching fire one after another, then the project itself"> | <img src="assets/ice.gif" width="280" alt="A chat freezing in three steps and breaking free of the ice"> | <img src="assets/question.gif" width="280" alt="A card above the footer showing the question a chat is waiting on"> |

<p align="center"><img src="assets/themes.gif" width="800" alt="The sidebar beside omp while Tern switches through ten themes"></p>

## Install

Needs Tern with vertical tabs, omp, git and Node.js with `node:sqlite` on `PATH`. Made and tested on Windows 11 with
Tern 1.0.5 and Node.js 26; other systems are untested.

1. In Tern, open Settings › Plugins, paste `https://github.com/isolmaz/tern-yan` under **Install…** and press
   **Install**. The same from a terminal:

   ```sh
   tern plugin install github.com/isolmaz/tern-yan
   ```

2. Add the omp part, one extension file in every omp profile (PowerShell or bash):

   ```sh
   node "$(tern plugin dir)/yan/omp/install.mjs"
   ```

The omp part tells the sidebar about background commands, questions and new names. Chats that were already open pick
it up when they are started again; until then they show what Tern knows about them.

To update, run the first command again with `--force`, then step 2.

## Remove

```sh
node "$(tern plugin dir)/yan/omp/install.mjs" --remove
tern plugin remove yan
```

Two folders stay until you delete them: `.omp/yan` in your home folder, and Tern's `plugin-data/yan`, on Windows in
`%LOCALAPPDATA%\Tern`. They hold chat names, folder paths and costs. If omp crashed or was killed, `.omp/yan` can also hold
an open question, the first line of the last answer, an error or a background command.

## Use

| Drag chats and projects | Search every profile | Right-click for the rest |
| --- | --- | --- |
| <img src="assets/drag.gif" width="190" alt="A chat dragged into Pinned, then a project dragged to the top of the list"> | <img src="assets/search.gif" width="190" alt="Typing in the search box leaves one chat, a click opens it"> | <img src="assets/menu.gif" width="360" alt="The menu of a chat: rename, color, limits, pin, snooze, hide, move, lock and close"> |

- **New chat** and the **+** on a project open a chat with the default profile. Click the profile name to choose it.
- Drag chats and projects to reorder them, and the lines between sections to resize them.
- Right-click a chat or a project for its menu.
- The ring around your picture is the limit of the default profile's account. Click either of them for all
  accounts, the default profile, and the settings of the sidebar and of Tern.
- A short tick on the left of a chat means it is open in a tab; the long bar marks the one on screen.
- The panel button beside the search switches Tern's own auto-hide: the sidebar stays open, or hides when the pointer leaves.
- The bell lists the chats that need you.
- The Shortcuts page of **Sidebar settings** shows the keys in effect.

<p align="center"><img src="assets/settings.gif" width="800" alt="The pages of Sidebar settings, with one switch that turns every effect off"></p>

Colors, fonts, language (English or Turkish), reduced motion, column width, tab colors and shortcuts follow Tern. Names and
order go the other way: rename or move a chat here and its Tern tab changes too.

Closing a tab with something still running in it asks first; Tern's own setting for confirming before closing applies here too.
A tab with an unsaved file, notebook or database stays open until you save or revert it.

Commands and questions shown under a chat have keys and passwords replaced by `…`. This recognizes the usual ways of
writing them, not every possible one.

If the list ever fails, Tern's own tab list comes back by itself. `Alt+Shift+M` switches between the two.

## Fire and ice

| | Level 1 | Level 2 | Level 3 |
| --- | --- | --- | --- |
| Chat fire: the part of the limit it uses in 5 hours at its speed of the last 30 minutes | 10% | 25% | 45%, only the highest chat |
| Ice: open and not written to | 1 hour | 6 hours | 1 day |

**Burn by** under Sidebar settings › Effects can switch chat fire to what the chat used since the limit was reset. What a
dollar takes from a limit is worked out from omp's readings of the last 3 days, so a new account burns only after omp
has read its limit. With two accounts of one provider in one profile, all its spending counts for the one omp read last.

A project burns by how many of the chats listed under it run at once and their share of all spending; a pinned chat burns
only in Pinned. Every effect can be turned off under Sidebar settings › Effects.

## Develop

| Folder | Runs in |
| --- | --- |
| `core` | Node: reads omp's files, keeps the state, builds the model |
| `window.luau` | Tern's window: tabs, agents, settings, shortcuts |
| `ui`, `styles` | the sidebar itself |
| `omp` | omp: the extension and its installer |

```sh
git clone https://github.com/isolmaz/tern-yan.git
cd tern-yan
tern plugin link .   # loads this folder; saving a file reloads it
node omp/install.mjs
node --test core/test/*.test.mjs omp/test/*.test.mjs
```

Set `YAN_OMP_HOME` to use another omp folder; `node tests/make-home.mjs <new folder>` makes a sample one.

Bug reports and pull requests are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). The icons are from [Lucide](https://lucide.dev), under [its own license](ui/LUCIDE-LICENSE).
