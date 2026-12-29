# frozen_string_literal: true

# OpenProject 17 only (OP1584). Some custom fields are active for a type but stand in no group
# of its form. 17 shows them anyway. 18 switches them off, and the API then returns them empty.
# This puts all of them onto the form at once, as an administrator would under
# Types > Form configuration. It does nothing when no field is missing.
TypeVariant.find_each do |variant|
  groups = variant.attribute_groups
  on_form = groups.reject { |group| group.is_a?(Type::QueryGroup) }.flat_map { |group| group.attributes.map(&:to_s) }
  missing = variant.custom_fields.sort_by(&:id).map(&:attribute_name) - on_form
  puts "type #{variant.type_id}: #{missing.size} active fields are not on the form"
  next if missing.empty?

  rows = groups.map do |group|
    [group.key, group.is_a?(Type::QueryGroup) ? [group.query] : group.attributes, group.display_name].compact
  end
  variant.attribute_groups = rows + [["Tracker fields", missing]]
  variant.save!
  puts "type #{variant.type_id}: all #{missing.size} are on the form now"
end
