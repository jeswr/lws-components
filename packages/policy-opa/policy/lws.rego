# Evaluates Linked Web Storage access grants.
#
# data.lws_grants holds the grants by ID, as written by toOpaData.
# input is an access query, as written by toOpaInput.
package lws

default allow := false

allow if count(granted) > 0

# The grants that allow the operation, for the decision log
granted contains id if {
	some id, grant in data.lws_grants
	some permission in grant.permissions
	assignee_matches(permission.assignee)
	input.action in permission.actions
	some target in permission.targets
	target_matches(target)
	every constraint in permission.constraints {
		constraint_holds(constraint)
	}
}

assignee_matches("http://xmlns.com/foaf/0.1/Agent")

assignee_matches(assignee) if assignee == input.subject

target_matches(target) if {
	target.kind == "resource"
	target.uri == input.resource
}

target_matches(target) if {
	target.kind == "collection"
	target.container in {input.resource} | {uri | some uri in input.containers}
	every refinement in target.refinements {
		operator_holds(refinement.operator, refinement.values, resource_values[refinement.operand])
	}
}

resource_values := {
	"type": input.types,
	"format": [format | format := input.format],
}

constraint_holds(constraint) if {
	constraint.operand in {"client", "purpose"}
	operator_holds(constraint.operator, constraint.values, [value | value := input[constraint.operand]])
}

constraint_holds(constraint) if {
	constraint.operand == "dateTime"
	time_holds(constraint.operator, constraint.epochMs)
}

time_holds("lt", limit) if input.now < limit

time_holds("lteq", limit) if input.now <= limit

time_holds("gt", limit) if input.now > limit

time_holds("gteq", limit) if input.now >= limit

operator_holds("isAnyOf", expected, actual) if {
	some value in expected
	value in actual
}

operator_holds("isAllOf", expected, actual) if {
	every value in expected {
		value in actual
	}
}

# Not satisfied when the request does not state a value
operator_holds("isNoneOf", expected, actual) if {
	count(actual) > 0
	every value in expected {
		not value in actual
	}
}
