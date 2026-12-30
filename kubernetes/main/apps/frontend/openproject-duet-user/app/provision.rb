# frozen_string_literal: true

require "json"

module ProvisionDuetUser
  LOGIN = "claude-duet"
  MAIL = "claude-duet@example.invalid"

  class Refused < StandardError; end

  def self.run
    token = ENV.delete("OPENPROJECT_API_TOKEN")
    raise Refused, "invalid API token format" unless /\Aopapi-[0-9a-f]{64}\z/.match?(token.to_s)

    dry_run = ENV.fetch("DRY_RUN", "true")
    raise Refused, "invalid DRY_RUN setting" unless %w[true false].include?(dry_run)

    ActionMailer::Base.perform_deliveries = false
    verdict = nil
    User.transaction do
      # Serialize two copies of this Job until the first commits or rolls back.
      User.connection.execute("SELECT pg_advisory_xact_lock(1582)")

      unless Setting.where(name: "hashed_token_pepper").count == 1
        raise Refused, "expected exactly one hashed_token_pepper row"
      end

      if AuthProvider.where(available: true).exists? || OpenProject::Plugins::AuthPlugin.providers.any?
        raise Refused, "active OmniAuth, OIDC or SAML provider"
      end

      project = Project.active.find_by(identifier: "haynes-engineering")
      raise Refused, "project missing or inactive" unless project

      source = User.find_by(login: "openproject-agent")
      raise Refused, "reference user missing, inactive or admin" unless source&.active? && !source.admin?

      roles = source.roles_for_project(project).sort_by(&:id)
      if roles.empty? || roles.any? { |role| !role.is_a?(ProjectRole) || role.builtin? }
        raise Refused, "reference user lacks assignable project roles"
      end

      names = roles.map(&:name)
      verify_role_names!(names) if dry_run == "false"

      # Include deleted accounts and case variants so they cannot be silently adopted.
      duet = User.unscoped.lock.find_by("LOWER(login) = ?", LOGIN)
      unless duet
        duet = User.create!(login: LOGIN, firstname: "Claude", lastname: "Duet", mail: MAIL,
                            status: :active, admin: false)
        membership = duet.members.build(project:)
        roles.each { |role| membership.member_roles.build(role:) }
        membership.save!
      end
      verify_account!(duet, project, roles)

      action = set_token!(duet, token)
      # Role names are configured data. Keep them on one line and scrub token-shaped values.
      names = names.map { |name| name.gsub(/(?:opapi-)?[0-9a-f]{64}/i, "[redacted]") }
      result = dry_run == "true" ? "dry run rolled back" : action
      verdict = "#{result}. users=1 memberships=1 roles=#{roles.size} #{JSON.generate(names)} api_tokens=1"
      raise ActiveRecord::Rollback if dry_run == "true"
    end
    verdict
  end

  def self.verify_role_names!(names)
    expected = JSON.parse(ENV.fetch("EXPECTED_ROLE_NAMES", "[]"))
    unless expected.is_a?(Array) && expected.all?(String) && expected.sort == names.sort
      raise Refused, "reference role names differ from the dry run"
    end
  rescue JSON::ParserError
    raise Refused, "expected role names must be a JSON array of strings"
  end

  def self.verify_account!(duet, project, roles)
    unless duet.instance_of?(User) && duet.login == LOGIN && duet.active? && !duet.admin? &&
           duet.mail == MAIL && duet.missing_authentication_method? && !duet.group_users.exists?
      raise Refused, "existing account differs from expected identity or rights"
    end

    # The unfiltered association includes global roles, shares and archived projects.
    memberships = duet.members.to_a
    membership = memberships.first
    expected_roles = roles.map(&:id)
    unless memberships.size == 1 && membership.project_id == project.id &&
           membership.entity_type.nil? && membership.entity_id.nil? &&
           membership.member_roles.map(&:role_id).sort == expected_roles &&
           membership.member_roles.none?(&:inherited_from?)
      raise Refused, "existing account differs from expected identity or rights"
    end
  end

  def self.set_token!(duet, token)
    digest = Token::API.hash_function(token)
    # Reading by stored value avoids the API lookup's automatic legacy-token upgrade.
    values = [digest, Token::API.legacy_hash_function(token)]
    if Token::API.where(value: values).where.not(user_id: duet.id).exists?
      raise Refused, "API token already belongs to another account"
    end

    tokens = Token::API.for_user(duet)
    current = tokens.to_a
    raise Refused, "existing account has multiple API tokens" if current.size > 1

    if current.first&.value == digest
      raise Refused, "existing API token has expired" if current.first.expired?

      return "unchanged"
    end

    tokens.delete_all
    tokens.create!(value: digest, token_name: "Claude Duet")
    current.empty? ? "created API token" : "rotated API token"
  end
end

begin
  verdict = ProvisionDuetUser.run
  File.write(ENV.fetch("DUET_VERDICT_FILE"), "#{verdict}\n")
rescue ProvisionDuetUser::Refused => error
  File.write(ENV.fetch("DUET_VERDICT_FILE"), "Refused: #{error.message}\n")
  exit 1
rescue StandardError
  # Exceptions and model errors can contain records, settings or credentials.
  File.write(ENV.fetch("DUET_VERDICT_FILE"), "Failed: provisioning transaction\n")
  exit 1
end
