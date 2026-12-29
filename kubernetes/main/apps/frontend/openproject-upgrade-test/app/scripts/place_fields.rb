# frozen_string_literal: true

# Some custom fields are active for a type but stand in no group of its form. 17 shows them
# in the API anyway. The upgrade switches them off ("was active but in no group; now inactive").
#
#   place_fields.rb list    17 only: counts them and keeps the list in /work/missing.json
#   place_fields.rb place   puts the fields of that list on the form, in 17 or in 18, as an
#                           administrator does under Types > Form configuration
require "json"

LIST = "/work/missing.json"

def out(line) = puts("@@ #{line}")

def fields_on(groups)
  groups.reject { |group| group.is_a?(Type::QueryGroup) }.flat_map { |group| group.attributes.map(&:to_s) }
end

if ARGV[0] == "list"
  missing = TypeVariant.find_each.to_h do |variant|
    keys = variant.custom_fields.map(&:attribute_name) - fields_on(variant.attribute_groups)
    [variant.id, keys.map { |key| key[/\d+/].to_i }.sort]
  end.reject { |_, ids| ids.empty? }
  File.write(LIST, missing.to_json)
  missing.each { |id, ids| out "type #{TypeVariant.find(id).type_id}: #{ids.size} active fields are not on its form: #{ids.join(', ')}" }
  out "types with such fields: #{missing.size}"
  exit
end

placed = 0
JSON.parse(File.read(LIST)).each do |variant_id, ids|
  variant = TypeVariant.find(variant_id)
  if TypeVariant.column_names.include?("attribute_groups") # 17
    groups = variant.attribute_groups
    todo = ids.map { |id| "custom_field_#{id}" } - fields_on(groups)
    rows = groups.map { |g| [g.key, g.is_a?(Type::QueryGroup) ? [g.query] : g.attributes, g.display_name].compact }
    variant.attribute_groups = rows + [["Tracker fields", todo]] if todo.any?
    variant.save!
  else # 18
    form = variant.form_configuration
    todo = ids - form.custom_field_ids
    form.custom_field_ids = form.custom_field_ids + todo if todo.any?
  end
  placed += todo.size
end
out "fields put on a form: #{placed}"
