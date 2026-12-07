-- Bundles the extension's stylesheet and scripts as an HTML dependency so
-- Quarto copies them into the output's lib folder and links them correctly.
-- Paths below are resolved relative to this filter's own directory.

-- A page is a landing page (no sidebar, centered content) when its front
-- matter sets `landing-page: true`, or by default when it is the project's
-- root index.qmd.  Set `landing-page: false` to opt out.
local function is_landing(meta)
  local opt = meta["landing-page"]
  if opt ~= nil then
    return opt == true or pandoc.utils.stringify(opt) == "true"
  end
  local input = quarto.doc.input_file
  local root = quarto.project.directory
  if not input or not root then return false end
  return pandoc.path.make_relative(input, root) == "index.qmd"
end

-- `drawing: true` (top level of _quarto.yml, or of one page) adds the drawing layer
-- (draw.js): a pencil button in the top bar to annotate the page and an easel button
-- for a whiteboard, with pen, highlighter and stroke eraser. The notes are kept in the
-- reader's browser.
local function truthy(v)
  return v ~= nil and (v == true or pandoc.utils.stringify(v) == "true")
end

local function escape_attr(s)
  return (s:gsub("&", "&amp;"):gsub('"', "&quot;"):gsub("<", "&lt;"):gsub(">", "&gt;"))
end

-- The optional `home` field (top level of _quarto.yml, or of one document) adds a house
-- button to the top bar, left of the other tool links:
--   home: ../index.html
-- or
--   home:
--     href: ../index.html
--     text: "Back to Course Page"   # tooltip and screen-reader label (default "Home")
--     icon: house                   # a Bootstrap icon name (default house)
-- A relative href is taken from the project root, like the other paths in _quarto.yml.
-- The filter hands the link to merge-toc.js in <meta name="custombook-home-*"> tags.

-- true when a file or folder exists at this path
local function path_exists(p)
  local f = io.open(p, "r")
  if f then f:close() return true end
  return os.rename(p, p) and true or false
end

local function home_meta(meta)
  local home = meta.home
  if home == nil then return nil end
  local href, text, icon
  if pandoc.utils.type(home) == "table" then
    href = home.href and pandoc.utils.stringify(home.href)
    text = home.text and pandoc.utils.stringify(home.text)
    icon = home.icon and pandoc.utils.stringify(home.icon)
  else
    href = pandoc.utils.stringify(home)
  end
  if href == nil or href == "" then return nil end
  -- A relative path is from the project root; it has to become relative to this page.
  -- Quarto already does that for a path in _quarto.yml that names an existing file or
  -- folder (so on a page in a subfolder it now resolves from the page); a path to
  -- something not there yet is left as written, and gets the way up to the root here.
  local offset = quarto.project.offset
  local input = quarto.doc.input_file
  if offset and offset ~= "" and offset ~= "." and not href:match("^%a[%w+.-]*:") and not href:match("^[/#]") then
    local target = href:gsub("[?#].*$", "")
    local resolved = input and target ~= "" and
      path_exists(pandoc.path.join({ pandoc.path.directory(input), target }))
    if not resolved then href = offset .. "/" .. href end
  end
  return string.format(
    '<meta name="custombook-home-href" content="%s">\n' ..
    '<meta name="custombook-home-text" content="%s">\n' ..
    '<meta name="custombook-home-icon" content="%s">',
    escape_attr(href), escape_attr(text or "Home"), escape_attr(icon or "house"))
end

function Pandoc(doc)
  if quarto.doc.is_format("html") then
    quarto.doc.add_html_dependency({
      name = "custombook",
      version = "1.0.0",
      stylesheets = { "bookstyles.css" },
      scripts = { "num_eq.js", "merge-toc.js" }
    })
    if is_landing(doc.meta) then
      quarto.doc.add_html_dependency({
        name = "custombook-landing",
        version = "1.0.0",
        stylesheets = { "landing.css" }
      })
    end
    if truthy(doc.meta.drawing) then
      quarto.doc.add_html_dependency({
        name = "custombook-draw",
        version = "1.0.0",
        stylesheets = { "draw.css" },
        scripts = { "draw.js" }
      })
    end
    local tags = home_meta(doc.meta)
    if tags then quarto.doc.include_text("in-header", tags) end
  end
  return doc
end
