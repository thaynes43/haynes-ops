# frozen_string_literal: true

Setting.api_tokens_enabled = "1"
Setting.user_format = "firstname_lastname"

project = Project.create!(name: "Engineering fixture", identifier: "haynes-engineering",
                          workspace_type: :project, public: false, active: true,
                          enabled_module_names: %w[work_package_tracking])
Project.create!(name: "Hidden fixture", identifier: "hidden-fixture",
                workspace_type: :project, public: false, active: true,
                enabled_module_names: %w[work_package_tracking])
ProjectType.create!(project:, type: Type.order(:position).first!)

role = ProjectRole.create!(name: "Board writer", permissions: %i[
  view_project view_work_packages add_work_packages add_work_package_comments
])
source = User.create!(login: "openproject-agent", firstname: "Board", lastname: "Agent",
                      mail: "openproject-agent@example.invalid", status: :active, admin: false)
membership = source.members.build(project:)
membership.member_roles.build(role:)
membership.save!
Token::API.create!(user: source, token_name: "Board fixture",
                   value: Token::API.hash_function(ENV.delete("FIXTURE_AGENT_TOKEN")))
