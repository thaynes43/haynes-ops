# frozen_string_literal: true

# Sends the API requests of our tools (opwork, the openproject MCP server, the portal)
# through the whole OpenProject application, inside this process. No port, no token: the
# process acts as the user of the API token that exists in the copy, and says so to the
# login step below. That works only in here and only while this script runs.
#
#   api_check.rb NAME [BASE]   reads everything, keeps checksums as NAME, compares with BASE
#   api_check.rb writes        the writes of opwork, on the copy
#
# Prints counts, HTTP codes, field keys, board numbers and names of types. Never a title, a
# note or a user.
require "digest"
require "json"

module ActAsToolUser
  def authenticate!(*) = $tool_user
end
Warden::Proxy.prepend(ActAsToolUser)

# The board pages have another login step. They are asked for as a person who is active.
module ActAsPerson
  def find_current_user = $person
end
ApplicationController.prepend(ActAsPerson)

$tool_user = Token::API.order(:id).first&.user or abort("no API token in the copy")
$person = User.active.where(type: "User").where.not(id: $tool_user.id).first or abort("no person in the copy")
WORK = ENV.fetch("WORK")
HOST = ENV.fetch("OPENPROJECT_HOST__NAME")
CUSTOM = /\AcustomField\d+\z/

def out(line) = puts("@@ #{line}")

def request(method, path, body = nil)
  env = Rack::MockRequest.env_for("https://#{HOST}/api/v3/#{path}",
                                  method:, input: body&.to_json, "CONTENT_TYPE" => "application/json",
                                  "HTTP_HOST" => HOST, "REMOTE_ADDR" => "127.0.0.1")
  code, _headers, reply = Rails.application.call(env)
  text = +""
  reply.each { |part| text << part }
  reply.close if reply.respond_to?(:close)
  [code, text.empty? ? {} : JSON.parse(text)]
end

def get(path)
  code, data = request("GET", path)
  return data if code == 200

  out "FAILED: GET #{path.sub(/\?.*/, '').sub(%r{projects/[^/]+}, 'projects/N').gsub(/\d+/, 'N')} answered #{code}"
  exit 1
  data
end

def elements(data) = data.dig("_embedded", "elements")

def query(filters, page = 1, size = 100)
  URI.encode_www_form(filters: filters.to_json, pageSize: size, offset: page, sortBy: '[["id","asc"]]')
end

def pages(path, filters)
  rows = []
  (1..).each do |page|
    data = get("#{path}?#{query(filters, page)}")
    rows += elements(data)
    return rows if elements(data).empty? || rows.size >= data["total"]
  end
end

def plain(value) = value.is_a?(Hash) && value.key?("raw") ? value["raw"] : value
def checksum(value) = value.blank? ? "empty" : Digest::SHA256.hexdigest(value.to_json)[0, 16]

# One work package as { key => checksum }. A key that the API does not send is not in here.
def item(data)
  links = data["_links"]
  row = data.select { |key, _| key.match?(CUSTOM) || %w[subject description lockVersion].include?(key) }
            .transform_values { |value| checksum(plain(value)) }
  links.each do |key, link|
    next unless key.match?(CUSTOM) || %w[status type parent assignee priority].include?(key)

    row[key] = checksum(link.is_a?(Array) ? link.pluck("href") : link["href"])
  end
  row.merge("kind" => links.dig("type", "title"))
end

def compare(old, new)
  out "  work packages: #{old.size} -> #{new.size}, missing now: #{(old.keys - new.keys).size}"
  tally = Hash.new { |hash, key| hash[key] = Hash.new(0) }
  (old.keys & new.keys).each do |id|
    before = old[id]
    after = new[id]
    ((before.keys | after.keys) - ["kind"]).each do |key|
      state = if !after.key?(key) then before[key] == "empty" ? "gone, was empty" : "GONE, HAD A VALUE"
              elsif !before.key?(key) then "new"
              else before[key] == after[key] ? "same" : "DIFFERENT"
              end
      tally[[before["kind"], state]][key] += 1
    end
  end
  tally.sort.each do |(kind, state), keys|
    out "  #{kind}, #{state}: #{state == 'same' ? "#{keys.values.sum} values" : keys.sort.map { |k, n| "#{k} #{n}" }.join(', ')}"
  end
end

# The boards: does the page load, and how many cards has each column? A column is a saved view,
# and the board page asks for it with this same request.
def boards
  Boards::Grid.order(:id).to_h do |board|
    env = Rack::MockRequest.env_for("https://#{HOST}/projects/#{board.project.identifier}/boards/#{board.id}",
                                    "HTTP_HOST" => HOST, "REMOTE_ADDR" => "127.0.0.1", "HTTP_ACCEPT" => "text/html")
    code, _headers, page = Rails.application.call(env)
    page.close if page.respond_to?(:close)
    cards = board.widgets.sort_by { |widget| [widget.start_row, widget.start_column] }.filter_map do |widget|
      view = widget.options["queryId"] || widget.options["query_id"] or next
      status, data = request("GET", "queries/#{view}?pageSize=1")
      status == 200 ? data.dig("_embedded", "results", "total") : "HTTP #{status}"
    end
    [board.id.to_s, "page #{code}, cards per column #{cards.join(' ')}"]
  rescue StandardError => e
    [board.id.to_s, e.class.name]
  end
end

# All saved views: which items does each one show?
def views
  User.current = $person
  Query.order(:id).to_h do |view|
    [view.id.to_s, checksum(view.results.work_packages.to_a.map(&:id).sort)]
  rescue StandardError => e
    [view.id.to_s, e.class.name]
  end
end

def read_all(name, base)
  get("users/me")
  lists = %w[statuses types priorities].to_h { |list| [list, elements(get(list)).size] }
  out "#{name}: #{lists.map { |list, count| "#{list} #{count}" }.join(', ')}"

  result = {}
  notes = {}
  everything = [{ status: { operator: "*", values: [] } }]
  elements(get("projects")).each do |project|
    get("projects/#{project['identifier']}")
    rows = pages("projects/#{project['id']}/work_packages", everything)
    rows.each { |row| result[row["id"].to_s] = item(row) }
    next if rows.empty?

    open_count = get("projects/#{project['id']}/work_packages?#{query([{ status: { operator: 'o', values: [] } }])}")["total"]
    portal = get("projects/#{project['id']}/work_packages?offset=1&pageSize=50&filters=%5B%5D")["total"]
    child = rows.find { |row| row.dig("_links", "parent", "href") }
    children = if child
                 parent = child.dig("_links", "parent", "href")[/\d+\z/]
                 get("projects/#{project['id']}/work_packages?#{query([{ parent: { operator: '=', values: [parent] } }])}")["total"]
               end
    text = get("projects/#{project['id']}/work_packages?#{query([{ subjectOrId: { operator: '**', values: ['upgrade'] } }])}")["total"]
    out "#{name}: project #{project['id']}: all #{rows.size}, open #{open_count}, portal #{portal}, children of one #{children.inspect}, text search #{text}"

    rows.each_slice([rows.size / 20, 1].max).map(&:first).each do |row|
      get("work_packages/#{row['id']}")
      get("work_packages/#{row['id']}/available_assignees")
      get("relations?#{URI.encode_www_form(filters: [{ involved: { operator: '=', values: [row['id'].to_s] } }].to_json)}")
      acts = elements(get("work_packages/#{row['id']}/activities"))
      acts.each { |act| notes[act["id"].to_s] = checksum(act.dig("comment", "raw")) }
      code, form = request("POST", "work_packages/#{row['id']}/form", { lockVersion: row["lockVersion"] })
      allowed = form.dig("_embedded", "schema", "status", "_embedded", "allowedValues")
      notes["form #{row['id']}"] = "#{code} #{allowed&.pluck('name')&.sort.inspect}"
    end
  end
  shown = views
  out "#{name}: saved views #{shown.size}, with an error #{shown.values.grep(/Error|Invalid/).size}"
  columns = boards
  columns.each { |id, text| out "#{name}: board #{id}: #{text}" }
  File.write("#{WORK}/api-#{name}.json", { "items" => result, "notes" => notes, "views" => shown, "boards" => columns }.to_json)
  out "#{name}: #{result.size} work packages, #{notes.size} notes and status forms of a sample"
  return unless base

  old = JSON.parse(File.read("#{WORK}/api-#{base}.json"))
  out "compared with #{base}:"
  compare(old["items"], result)
  changed = old["notes"].count { |id, sum| notes[id] != sum }
  out "  notes and status forms: #{old['notes'].size}, different: #{changed}"
  out "  saved views: #{old['views'].size}, with other items: #{old['views'].count { |id, sum| shown[id] != sum }}"
  out "  boards: #{old['boards'].size}, with another result: #{old['boards'].count { |id, text| columns[id] != text }}"
end

# The order of opwork: read, write with lockVersion, read back.
def write_checks
  types = elements(get("types")).to_h { |type| [type["name"], type["id"]] }
  statuses = elements(get("statuses")).to_h { |status| [status["name"], status["_links"]["self"]["href"]] }
  project = Project.find_by!(identifier: "haynes-engineering").id
  newest = lambda do |kind|
    id = WorkPackage.where(project_id: project, type_id: types.fetch(kind)).maximum(:id)
    get("work_packages/#{id}")
  end

  %w[Epic Story].each do |kind|
    row = newest.call(kind)
    code, = request("POST", "work_packages/#{row['id']}/activities", { comment: { raw: "rehearsal" } })
    out "#{kind}: note #{code}"
    row = newest.call(kind)
    fields = { "customField2" => "rehearsal", "customField5" => { raw: "rehearsal" } }
    code, = request("PATCH", "work_packages/#{row['id']}", fields.merge(lockVersion: row["lockVersion"]))
    now = newest.call(kind)
    kept = item(row).count { |key, sum| key.match?(CUSTOM) && !fields.key?(key) && item(now)[key] == sum }
    read_back = now["customField2"] == "rehearsal" && plain(now["customField5"]) == "rehearsal"
    out "#{kind}: change of two fields #{code}, read back #{read_back}, other fields unchanged #{kept} of #{item(row).keys.grep(CUSTOM).size - 2}"
    _, form = request("POST", "work_packages/#{row['id']}/form", { lockVersion: now["lockVersion"] })
    target = (form.dig("_embedded", "schema", "status", "_embedded", "allowedValues") || [])
             .find { |status| status["name"] != now.dig("_links", "status", "title") }
    if target
      body = { lockVersion: now["lockVersion"], _links: { status: { href: target["_links"]["self"]["href"] } } }
      code, = request("PATCH", "work_packages/#{row['id']}", body)
      out "#{kind}: change of status #{code}, read back #{newest.call(kind).dig('_links', 'status', 'title') == target['name']}"
    else
      out "#{kind}: no other status is allowed for this item"
    end
  end

  { "Epic" => "Saga", "Story" => "Epic" }.each do |kind, parent|
    above = newest.call(parent)["id"]
    other = newest.call("Story")["id"]
    body = { subject: "rehearsal", description: { raw: "rehearsal" }, customField6: "rehearsal-#{kind}",
             customField11: { raw: "rehearsal" }, customField4: { raw: "rehearsal" },
             _links: { type: { href: "/api/v3/types/#{types.fetch(kind)}" }, status: { href: statuses.fetch("Ungroomed") },
                       parent: { href: "/api/v3/work_packages/#{above}" } } }
    code, made = request("POST", "projects/haynes-engineering/work_packages", body)
    good = code == 201 && made["customField6"] == body[:customField6] && plain(made["customField4"]) == "rehearsal"
    out "#{kind}: create #{code}, fields read back #{good}"
    next unless code == 201

    code, = request("POST", "work_packages/#{made['id']}/relations",
                    { type: "relates", _links: { to: { href: "/api/v3/work_packages/#{other}" } } })
    out "#{kind}: relation #{code}"
  end
end

ARGV[0] == "writes" ? write_checks : read_all(ARGV[0], ARGV[1])
$stdout.flush
exit!(0) # the requests above ended the frame of `rails runner`, so nothing is left to close
